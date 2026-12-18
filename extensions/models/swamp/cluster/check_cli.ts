/**
 * The offline check through the swamp CLI. Inside the harness sandbox, with
 * the scratch repo of fixture.ts, it runs the shipped `cluster-apply`
 * workflow against each provider in turn: every phase is its own method
 * execution of the registered cluster behavior, which reaches the provider
 * and `@swamp/ssh` through `runModel` and its secrets through the vault. The
 * member's CLI is the real swamp CLI in a member repo, and its measurement is
 * the real one (member_double.ts, `cli` mode).
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-run check_cli.ts
 *
 * It needs what the harness needs, the exact swamp build and a cached swamp
 * sign-in.
 */
import assert from "node:assert/strict";
import { insideSandbox, sandbox } from "../../provider/contract/ssh_harness.ts";
import { type Bench, Fixture, openBench } from "./fixture.ts";
import { type RigKind } from "./rigs.ts";
import { release } from "../serve/state.ts";
import { load } from "./state.ts";

const WORKFLOW = "@ehazlett/swamp/cluster-apply";
const kinds: RigKind[] = ["nox", "ssh"];

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile) yield path;
  }
}

async function check() {
  const base = Deno.env.get("TMPDIR")!;
  const version = await new Deno.Command("swamp", { args: ["--version"] })
    .output();
  assert.equal(
    new TextDecoder().decode(version.stdout).trim(),
    "swamp " + release.version,
  );
  const bench: Bench = await openBench(base);
  const { repo, sshd, secrets } = bench;
  const leaked = (text: string) =>
    Object.values(secrets).some((value) => text.includes(value));
  const printed: string[] = [];
  let dispatched = 0;
  // Every CLI call is a new process. Its output must hold no secret.
  async function command(cwd: string, args: string[], expectFailure = false) {
    const result = await new Deno.Command("swamp", {
      cwd,
      signal: AbortSignal.timeout(300000),
      args: [...args, "--json"],
      stdin: "null",
    }).output();
    const text = new TextDecoder().decode(result.stdout);
    const err = new TextDecoder().decode(result.stderr);
    printed.push(text, err);
    assert(!leaked(text) && !leaked(err), "private CLI output");
    if (args[0] === "workflow" && args[1] === "run") dispatched++;
    if (result.success === expectFailure) {
      throw new Error(
        "Unexpected CLI status for " + args.slice(0, 3).join(" ") + " (" +
          result.code + ")\n" + text.slice(-3000) + err.slice(-2000),
      );
    }
    return JSON.parse(text);
  }
  const cli = async (args: string[], expectFailure = false) => {
    if (args[0] === "workflow" && ["run", "resume"].includes(args[1])) {
      const validation = await command(repo.dir, [
        "workflow",
        "validate",
        args[2],
      ]);
      assert(validation.passed);
    }
    return await command(repo.dir, args, expectFailure);
  };
  try {
    const dag = repo.dir + "/workflows/workflow-cluster-apply.yaml";
    await Deno.copyFile(
      new URL("./workflows/cluster-apply.yaml", import.meta.url),
      dag,
    );
    const summary = () =>
      cli(["report", "get", "@swamp/workflow-summary", "--workflow", WORKFLOW]);
    for (const kind of kinds) {
      const f = await Fixture.open(bench, kind);
      try {
        // One cluster behavior per provider. The workflow takes its name:
        // the first has the default one, the second is passed as an input.
        const named = kind !== kinds[0];
        const cluster = named ? "cluster-" + kind : "aster-cluster";
        const input = named ? ["--input", "cluster=" + cluster] : [];
        await cli([
          "behavior",
          "create",
          "@ehazlett/swamp/cluster",
          cluster,
          "--global-arg",
          "stateDir=" + f.root,
        ]);
        // The member's own repo, where its CLI runs the delivered payloads.
        const memberRepo = "member-" + kind;
        await command(base, [
          "repo",
          "init",
          memberRepo,
          "--tool",
          "none",
          "--no-vault",
        ]);
        const which = await new Deno.Command("sh", {
          args: ["-c", "command -v swamp"],
        }).output();
        await f.editSmoke((control) => {
          control.mode = "cli";
          control.repo = base + "/" + memberRepo;
          control.swamp = new TextDecoder().decode(which.stdout).trim();
          control.env = Object.fromEntries(
            [
              "HOME",
              "PATH",
              "TMPDIR",
              "SWAMP_CONFIG_DIR",
              "SWAMP_HOME",
              "DENO_DIR",
              "SWAMP_NO_TELEMETRY",
              "SWAMP_NO_INBOX_NOTICE",
            ].map((name) => [name, Deno.env.get(name)!]),
          );
        });

        const proposal = await cli(["behavior", "run", cluster, "plan"]);
        const fingerprint = proposal.dataArtifacts[0].attributes.fingerprint;
        assert.equal(await f.rig.made(), 0);
        const run = async (fp?: string, fail = false) => {
          const r = await cli([
            "workflow",
            "run",
            WORKFLOW,
            ...input,
            ...fp ? ["--input", "fingerprint=" + fp] : [],
          ], fail);
          const history = await cli(["workflow", "history", "get", r.id]);
          assert.equal(history.status, fail ? "failed" : "succeeded");
          const final = history.jobs[0].steps.find((s: { name: string }) =>
            s.name === "finalize"
          ).outputs;
          assert.equal(final.applyRunId, r.id);
          return final;
        };
        const first = await run(fingerprint);
        const second = await run();
        for (const o of [first, second]) {
          assert(
            o.simulated && o.synthetic && o.status === "verified" &&
              o.placement === "verified",
            kind + ": " + o.phase + " " + o.reason,
          );
          assert(o.providerId && o.machineId);
          assert.equal(o.memberId, f.memberId);
          assert.equal(o.operationId, f.rig.operation?.id ?? null);
          assert.equal(o.resolvedVersion, release.version);
        }
        for (const field of ["providerBinding", "providerId", "machineId"]) {
          assert.equal(first[field], second[field]);
        }
        for (const field of ["applyRunId", "smokeRunId", "marker"]) {
          assert.notEqual(first[field], second[field]);
        }
        const stale = await run(fingerprint, true);
        assert.equal(stale.reason, "stale plan");
        await summary();
        // Another apply holds the claim. A resume of the old run gets none.
        const other = await cli([
          "behavior",
          "run",
          cluster,
          "claim",
          "--input",
          "run=" + crypto.randomUUID(),
        ]);
        assert(other.dataArtifacts[0].attributes.generation);
        const before = await load(f.root);
        const hubCalls = f.calls.length;
        const runs = Object.keys((await f.smoke()).runs).length;
        const resumed = await cli([
          "workflow",
          "resume",
          WORKFLOW,
          "--run",
          stale.applyRunId,
          "--from",
          "propose",
        ], true);
        for (const phase of ["propose", "finalize"]) {
          const step = resumed.jobs[0].steps.find((s: { name: string }) =>
            s.name === phase
          );
          assert.equal(step.outputs.reason, "stale claim");
        }
        await summary();
        assert.deepEqual(await load(f.root), before);
        assert.equal(f.calls.length, hubCalls);
        assert.equal(await f.rig.made(), 1);
        assert.equal(f.count("federation.token.create"), 1);
        // Two verified applies: two real smoke runs, measured on the member.
        assert.equal(runs, 2);
        const member = await f.memberState();
        assert(member.accepted && member.guest.running);

        // An invalid DAG dispatches nothing. Validation checks the methods
        // of the behavior the workflow names by default.
        if (!named) {
          const valid = await Deno.readTextFile(dag);
          await Deno.writeTextFile(
            dag,
            valid.replace("methodName: claim", "methodName: absent"),
          );
          const previous = dispatched;
          await assert.rejects(() =>
            cli(["workflow", "run", WORKFLOW])
          );
          assert.equal(dispatched, previous);
          assert.equal(f.calls.length, hubCalls);
          assert.deepEqual(await load(f.root), before);
          await Deno.writeTextFile(dag, valid);
        }
        console.log(
          kind + ": two verified CLI applies, two independent measurements, " +
            "one machine, one enrollment. Stale plan and resume refused.",
        );
      } finally {
        await f.close();
      }
    }
    // No secret and no private key in anything the runs left or printed.
    let files = 0;
    for await (const path of walk(base)) {
      if (path === bench.secretsFile || path.startsWith(sshd.dir + "/")) {
        continue;
      }
      if (/\/members\/[^/]+\/root\//.test(path)) continue;
      files++;
      const content = new TextDecoder().decode(await Deno.readFile(path));
      assert(!leaked(content), "a secret is in " + path);
    }
    await repo.audit(base, [sshd.dir]);
    assert(files > 100 && !leaked(printed.join("\n")));
    console.log(
      "Simulated, through the real workflow and both providers. " + files +
        " files hold no secret and no key.",
    );
  } finally {
    await sshd.stop();
  }
}

if (import.meta.main) {
  if (insideSandbox()) await check();
  else {
    const result = await sandbox(new URL(import.meta.url));
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.trim());
      Deno.exit(1);
    }
  }
}
