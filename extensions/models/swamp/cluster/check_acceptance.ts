/**
 * The offline acceptance suite: the eight first-milestone scenarios of
 * acceptance.ts, each against every provider rig, through the swamp CLI and
 * the shipped `cluster-apply` workflow.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-run check_acceptance.ts [<rig>: <scenario name> ...]
 *
 * Each rig's scenarios run in a harness sandbox of their own (bubblewrap: no
 * network but its own loopback, an isolated HOME, no inherited serve
 * settings), with the scratch repo of fixture.ts. Every phase of an apply is
 * its own method execution of the registered cluster behavior, which reaches
 * the provider and `@swamp/ssh` through `runModel` and its secrets through the
 * vault. The member runs the real swamp CLI in a repo of its own.
 *
 * After every scenario, pass or fail, the secret audit reads everything the
 * runs left and printed (see `scan` below). Any hit fails the scenario.
 *
 * It prints one JSON line per scenario and rig, and one audit line per
 * sandbox. acceptance_test.ts runs it. It needs what the harness needs, the
 * exact swamp build and a cached swamp sign-in.
 */
import assert from "node:assert/strict";
import {
  insideSandbox,
  repoRoot,
  settled,
} from "../../provider/contract/ssh_harness.ts";
import { costs, runGroups, shard, shardCount } from "../test_plan.ts";
import { release } from "../serve/state.ts";
import {
  acceptance,
  type AuditReport,
  type Bed,
  type Proposal,
} from "./acceptance.ts";
import { Audit, generateTlsKey, walk, WHOLE_KEY } from "./audit.ts";
import { type Bench, Fixture, openBench } from "./fixture.ts";
import { type RigKind } from "./rigs.ts";
import { type Observation, observation } from "./state.ts";

const WORKFLOW = "@ehazlett/swamp/cluster-apply";
export const kinds: RigKind[] = ["nox", "ssh"];
export const caseName = (kind: RigKind, name: string) => kind + ": " + name;
/** Every scenario, for every rig: none is left out for a provider. */
export const allNames = kinds.flatMap((kind) =>
  Object.keys(acceptance).map((name) => caseName(kind, name))
);

export interface Line {
  name: string;
  ok: boolean;
  ms: number;
  /** What the audit after this scenario read. */
  audit?: AuditReport;
  error?: string;
}
export interface Summary {
  audit: true;
  rig: RigKind;
  /** The cases this sandbox ran. */
  names: string[];
  /** No interface but the sandbox's own loopback. */
  interfaces: string[];
  files: number;
  fixtures: number;
  secrets: string[];
  planted: number;
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const latin1 = new TextDecoder("latin1");

/** Nothing here can reach anything but this sandbox's loopback. */
export async function offline() {
  // Deno keeps /sys and /proc to itself: ask the kernel through a process.
  const read = async (command: string, args: string[]) => {
    const result = await new Deno.Command(command, { args, stdin: "null" })
      .output();
    assert(result.success, command + " failed");
    return text(result.stdout).trim().split("\n");
  };
  // The interfaces of this network namespace. /sys shows the host's.
  const interfaces = (await read("cat", ["/proc/net/dev"]))
    .filter((line) => line.includes(":"))
    .map((line) => line.split(":")[0].trim());
  assert.deepEqual(interfaces, ["lo"], "an interface besides loopback");
  const routes = await read("cat", ["/proc/net/route"]);
  assert.equal(routes.length, 1, "a route out of the sandbox");
  // A connection to anywhere else fails at once: there is no way out.
  const out = await new Deno.Command("bash", {
    args: ["-c", "exec 3<>/dev/tcp/192.0.2.1/9"],
    stdin: "null",
    stdout: "null",
    stderr: "piped",
    signal: AbortSignal.timeout(10000),
  }).output();
  assert(!out.success, "a connection left the sandbox");
  assert.match(text(out.stderr), /unreachable/i);
  for (const name of Object.keys(Deno.env.toObject())) {
    assert(
      !/^SWAMP_(SERVE|SERVER)_/.test(name),
      "an inherited serve setting: " + name,
    );
  }
  assert(Deno.env.get("HOME")!.startsWith(Deno.env.get("TMPDIR")! + "/"));
  return interfaces;
}

async function check(names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const interfaces = await offline();
  const version = await new Deno.Command("swamp", { args: ["--version"] })
    .output();
  assert.equal(text(version.stdout).trim(), "swamp " + release.version);
  const which = text(
    (await new Deno.Command("sh", { args: ["-c", "command -v swamp"] })
      .output()).stdout,
  ).trim();

  // Every secret of the run is made now. The serve's TLS key is a real key.
  const bench: Bench = await openBench(base, { key: await generateTlsKey() });
  const { repo, sshd, secrets } = bench;
  const audit = new Audit();
  for (const [name, value] of Object.entries(secrets)) audit.add(name, value);
  audit.add("fleet key", bench.fleetKey.privateKey);
  audit.add("sshd host key", await Deno.readTextFile(sshd.dir + "/host_key"));

  /** Everything swamp printed, from every process. */
  const printed: string[] = [];
  async function swamp(
    cwd: string,
    args: string[],
    expect: "ok" | "fail" | "any" = "ok",
  ) {
    const result = await new Deno.Command("swamp", {
      cwd,
      signal: AbortSignal.timeout(600000),
      args: [...args, "--json"],
      stdin: "null",
    }).output();
    const out = text(result.stdout);
    const err = text(result.stderr);
    printed.push(out, err);
    if (expect !== "any" && result.success !== (expect === "ok")) {
      throw new Error(
        "swamp " + args.slice(0, 3).join(" ") + " exited " + result.code +
          "\n" + out.slice(-3000) + err.slice(-2000),
      );
    }
    try {
      return JSON.parse(out);
    } catch {
      return null;
    }
  }
  const cli = (args: string[], expect: "ok" | "fail" | "any" = "ok") =>
    swamp(repo.dir, args, expect);

  /** The vault's secrets, read once each. They are never printed here. */
  const vaulted = new Set<string>();
  async function vaultSecrets() {
    const found = await new Deno.Command("swamp", {
      cwd: repo.dir,
      args: ["vault", "list", "--json"],
      stdin: "null",
    }).output();
    const vaults: string[] = JSON.parse(text(found.stdout)).results.map((
      v: { name: string },
    ) => v.name);
    assert(vaults.includes("default"), "the vaults could not be listed");
    for (const vault of vaults) {
      const listed = await new Deno.Command("swamp", {
        cwd: repo.dir,
        args: ["vault", "list-keys", vault, "--json"],
        stdin: "null",
      }).output();
      assert(listed.success, "the vault's keys could not be listed");
      const keys: unknown = JSON.parse(text(listed.stdout)).secretKeys;
      assert(Array.isArray(keys), "the vault's keys could not be listed");
      if (vault === "default") assert(keys.length >= 6, "the vault is empty");
      for (const entry of keys) {
        const key = String(entry);
        if (vaulted.has(vault + "/" + key)) continue;
        const read = await new Deno.Command("swamp", {
          cwd: repo.dir,
          args: ["vault", "read-secret", vault, key, "--force", "--json"],
          stdin: "null",
        }).output();
        assert(read.success, "a vault secret could not be read: " + key);
        const value = JSON.parse(text(read.stdout)).value;
        assert(typeof value === "string" && value.length > 0, key);
        audit.add("vault " + key, value);
        vaulted.add(vault + "/" + key);
      }
    }
  }

  /** Where a secret may be: the test's own list, key files, the member. */
  const kept = (path: string) =>
    path === bench.secretsFile ||
    /^(host_key|user_key_\d+|other_host_key)$/.test(
      path.startsWith(sshd.dir + "/") ? path.slice(sshd.dir.length + 1) : "",
    ) ||
    // A worker machine's host key, and the files a worker's tokens are
    // delivered to.
    /\/machine-[0-9.]+\/host_key$/.test(path) ||
    /\/workers\/secrets\/[a-z0-9-]+@[0-9.]+\/(token|server-token)$/.test(
      path,
    ) ||
    /\/members\/[^/]+\/root\/(club|signin|key|cert|ca|access|join)$/.test(path);
  const fixtures = ["extensions/models/provider", "extensions/models/swamp"]
    .map((dir) => repoRoot() + dir);

  /**
   * The secret audit. It looks for every secret of the run (the join token,
   * the sign-in and club credentials, the TLS key, the member's access token,
   * every SSH private key and everything else the vault holds), raw and
   * encoded, in:
   *
   * - every file under the sandbox: the swamp data directory of the
   *   management repo and of every member repo (data, method outputs, run
   *   history, reports, logs, the stored plans, the vault's own store), the
   *   controller, provider and serve journals, the sshd's log and
   *   configuration, the fake API's log, the member doubles' state, HOME;
   * - everything every swamp process printed, to stdout and stderr;
   * - the committed fixtures: the provider and swamp packages of the checkout.
   *
   * The only files left out are the test's own list of secrets, the sshd's
   * private key files and the files a secret is delivered to on the member.
   * It also fails on any whole private key, whoever made it.
   */
  /** The clusters of the row that runs now, for their worker tokens. */
  let current: Fixture[] = [];
  async function scan(vault = true): Promise<AuditReport> {
    if (vault) await vaultSecrets();
    // The tokens the worker double delivered are secrets too.
    for (const [i, f] of current.entries()) {
      for (const [name, value] of Object.entries(await f.workerTokens())) {
        const as = "worker " + (i ? f.environment.cluster + " " : "") + name;
        if (!audit.names.includes(as)) audit.add(as, value);
      }
    }
    const all = printed.join("\n");
    audit.check(all, "what swamp printed");
    assert(!WHOLE_KEY.test(all), "a private key is in what swamp printed");
    let files = 0;
    let fixed = 0;
    await settled(async () => {
      files = fixed = 0;
      for (const root of [base, ...fixtures]) {
        for await (const path of walk(root)) {
          if (kept(path)) continue;
          const content = latin1.decode(await Deno.readFile(path));
          audit.check(content, path);
          // audit.ts and the harness name the armour line. No key follows it.
          assert(!WHOLE_KEY.test(content), "a private key is in " + path);
          if (root === base) files++;
          else fixed++;
        }
      }
    });
    return {
      files,
      fixtures: fixed,
      secrets: audit.names,
      printed: all.length,
    };
  }

  /**
   * Prove the scan: put each secret, in each form, in each kind of place the
   * scan reads, and expect a failure that names it. Returns the count.
   */
  async function planted(f: Fixture) {
    const forms: Record<string, (value: string) => string> = {
      "as it is": (v) => v,
      "base64": (v) => btoa(v),
      "base64 inside a larger block": (v) => btoa("x" + v + "yz"),
      "base64 at the third offset": (v) => btoa("xy" + v),
      "base64url": (v) =>
        btoa("xy" + v).replaceAll("+", "-").replaceAll("/", "_"),
      "JSON": (v) => JSON.stringify({ stdout: v }),
    };
    const places = [
      repo.dir + "/.swamp/planted-data.json",
      f.root + "/planted-journal.json",
      f.dir + "/planted-provider.log",
      sshd.dir + "/planted-sshd.log",
      f.memberDir + "/planted-member.json",
      Deno.env.get("HOME")! + "/planted-home",
    ];
    const values: Record<string, string> = {
      ...secrets,
      "fleet key": bench.fleetKey.privateKey,
    };
    let found = 0;
    const expectHit = async (secret: string, where: string) => {
      const error = await scan(false).then(() => null, (e: Error) => e);
      assert(
        error && error.message.startsWith("secret audit: " + secret + " ("),
        "the scan missed " + secret + " " + where + ": " + error?.message,
      );
      assert(!audit.find(error.message), "the scan printed a secret");
      found++;
    };
    let turn = 0;
    for (const [secret, value] of Object.entries(values)) {
      for (const [form, encode] of Object.entries(forms)) {
        // Each secret in each form, the places in turn.
        const place = places[turn++ % places.length];
        await Deno.writeTextFile(place, "before " + encode(value) + " after");
        try {
          await expectHit(secret, form + " in " + place);
        } finally {
          await Deno.remove(place);
        }
      }
    }
    // In what swamp printed, and one line of a key on its own.
    printed.push("noise " + btoa(secrets.join) + " noise");
    await expectHit("join", "in CLI output");
    printed.pop();
    const line = secrets.key.split("\n")[1];
    await Deno.writeTextFile(places[0], JSON.stringify({ line }));
    await expectHit("key", "as one line");
    await Deno.remove(places[0]);
    await scan();
    return found;
  }

  /** One cluster of a row: its behavior and its member's own repo. */
  async function open(fixture: Fixture): Promise<Bed> {
    // The scenario's whole parameter: a cluster behavior over one
    // provider behavior, named in the operator's entry.
    const cluster = "cluster-" + fixture.n;
    await cli([
      "behavior",
      "create",
      "@ehazlett/swamp/cluster",
      cluster,
      "--global-arg",
      "stateDir=" + fixture.root,
    ]);
    // The member's own repo, where its CLI runs the delivered payloads.
    const memberRepo = base + "/member-" + fixture.n;
    await swamp(base, [
      "repo",
      "init",
      "member-" + fixture.n,
      "--tool",
      "none",
      "--no-vault",
    ]);
    const env = Object.fromEntries(
      [
        "HOME",
        "PATH",
        "TMPDIR",
        "SWAMP_CONFIG_DIR",
        "SWAMP_HOME",
        "DENO_DIR",
        "SWAMP_NO_TELEMETRY",
        "SWAMP_NO_INBOX_NOTICE",
      ].map((key) => [key, Deno.env.get(key)!]),
    );
    await fixture.editSmoke((control) => {
      control.mode = "cli";
      control.repo = memberRepo;
      control.swamp = which;
      control.env = env;
    });
    const run = (fingerprint?: string) => [
      "workflow",
      "run",
      WORKFLOW,
      "--input",
      "cluster=" + cluster,
      ...fingerprint ? ["--input", "fingerprint=" + fingerprint] : [],
    ];
    return {
      f: fixture,
      async plan() {
        const result = await cli(["behavior", "run", cluster, "plan"]);
        return result.dataArtifacts[0].attributes as Proposal;
      },
      async proposals() {
        const found = await cli([
          "data",
          "query",
          'model("' + cluster + '") && specName == "plan"',
          "--select",
          "content",
        ]);
        return found.results as Proposal[];
      },
      async apply(fingerprint) {
        const validation = await cli(["workflow", "validate", WORKFLOW]);
        assert(validation.passed, "the workflow is not valid");
        // The workflow fails unless the apply is verified.
        const result = await cli(run(fingerprint), "any");
        assert(result?.id, "the workflow run printed no result");
        const history = await cli([
          "workflow",
          "history",
          "get",
          result.id,
        ]);
        const final =
          history.jobs[0].steps.find((s: { name: string }) =>
            s.name === "finalize"
          ).outputs;
        const o = observation.parse(final);
        assert.equal(o.applyRunId, result.id);
        assert.equal(
          history.status,
          o.status === "verified" ? "succeeded" : "failed",
        );
        return o as Observation;
      },
      async interrupt(op) {
        const stalled = await fixture.stallAt(op);
        const child = new Deno.Command("swamp", {
          cwd: repo.dir,
          args: [...run(), "--json"],
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const output = child.output();
        await stalled();
        child.kill("SIGKILL");
        const result = await output;
        printed.push(text(result.stdout), text(result.stderr));
        assert(!result.success, "the interrupted apply finished");
        // What it left running on the member goes with it.
        await new Deno.Command("pkill", { args: ["-x", "sleep"] }).output();
      },
      logins: async () => (await sshd.accepted()).length,
      async memberRun(id) {
        const result = await new Deno.Command(which, {
          cwd: memberRepo,
          args: ["workflow", "history", "get", id, "--json"],
          clearEnv: true,
          env,
          stdin: "null",
        }).output();
        printed.push(text(result.stdout), text(result.stderr));
        assert(result.success, "the member has no such run");
        return JSON.parse(text(result.stdout));
      },
      audit: async () => {
        await fixture.rig.flush();
        return await scan();
      },
      async planted() {
        plantedCount = await planted(fixture);
        return plantedCount;
      },
    };
  }

  let last: AuditReport | undefined;
  let plantedCount = 0;
  let failed = false;
  try {
    await Deno.copyFile(
      new URL("./workflows/cluster-apply.yaml", import.meta.url),
      repo.dir + "/workflows/workflow-cluster-apply.yaml",
    );
    for (const name of names) {
      const kind = kinds.find((k) => name.startsWith(k + ": "))!;
      const scenario = acceptance[name.slice(kind.length + 2)];
      const started = performance.now();
      const line: Line = { name, ok: true, ms: 0 };
      let opened: Fixture[] = [];
      current = [];
      try {
        opened = current = scenario.clusters
          ? await Fixture.openShared(
            bench,
            kind,
            scenario.clusters,
            scenario.workers!,
          )
          : [
            await Fixture.open(
              bench,
              kind,
              undefined,
              undefined,
              scenario.workers,
            ),
          ];
        const beds: Bed[] = [];
        for (const fixture of opened) beds.push(await open(fixture));
        await scenario.run(beds[0], beds);
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 3000);
      }
      // The audit runs after every row, whatever the row did.
      try {
        if (opened.length) {
          // What an operator would read about the runs is output too.
          await cli(
            [
              "report",
              "get",
              "@swamp/workflow-summary",
              "--workflow",
              WORKFLOW,
            ],
            "any",
          );
          for (const f of opened) {
            await cli([
              "report",
              "get",
              "@swamp/method-summary",
              "--model",
              "cluster-" + f.n,
            ], "any");
          }
          await opened[0].rig.flush();
        }
        last = line.audit = await scan();
      } catch (error) {
        line.ok = false;
        const message = String((error as Error).message ?? error).slice(0, 500);
        line.error = line.error ? message + "\n" + line.error : message;
      }
      for (const f of opened) {
        try {
          await f.close();
        } catch (error) {
          line.ok = false;
          line.error ??= String((error as Error).stack ?? error).slice(0, 3000);
        }
      }
      line.ms = Math.round(performance.now() - started);
      if (audit.find(JSON.stringify(line))) {
        line.ok = false;
        line.error = "a secret is in a failure";
        delete line.audit;
      }
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
    if (last) {
      const summary: Summary = {
        audit: true,
        rig: kinds.find((k) => names[0].startsWith(k + ": "))!,
        names,
        interfaces,
        files: last.files,
        fixtures: last.fixtures,
        secrets: last.secrets,
        planted: plantedCount,
      };
      console.log(JSON.stringify(summary));
    }
    if (failed) Deno.exit(1);
  } finally {
    await sshd.stop();
  }
}

/**
 * Run the cases: each rig's spread over shards (SWAMP_TEST_SHARDS), each
 * shard a sandbox of its own, side by side. One line per case, and one audit
 * line per sandbox.
 */
export function runCases(names: string[]) {
  const groups = kinds.flatMap((kind) =>
    shard(
      names.filter((name) => name.startsWith(kind + ": ")),
      shardCount(),
      costs.acceptance,
    )
  );
  return runGroups<Line | Summary>(
    new URL(import.meta.url),
    groups,
    costs.acceptance,
  );
}

if (import.meta.main) {
  const names = Deno.args.length ? Deno.args : allNames;
  for (const name of names) assert(allNames.includes(name), "unknown: " + name);
  if (insideSandbox()) await check(names);
  else {
    const result = await runCases(names);
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.trim());
      Deno.exit(1);
    }
  }
}
