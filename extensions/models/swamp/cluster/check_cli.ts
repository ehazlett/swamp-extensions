// Separate process check. Run inside a loopback-only namespace with cached CLI sign-in.
import assert from "node:assert/strict";
import { Fixture } from "./fixture.ts";
import { measureBehavior, release } from "../serve/state.ts";
import { load } from "./state.ts";
import { transition } from "./controller.ts";

export async function prepare(
  f: Fixture,
  observe?: (args: string[], stdout: string, stderr: string) => void,
) {
  const base = f.base;
  const management = base + "/management";
  const member = base + "/member";
  const home = Deno.env.get("HOME")!;
  const env = {
    HOME: home,
    PATH: Deno.env.get("PATH")!,
    TMPDIR: Deno.env.get("TMPDIR") ?? base,
    SWAMP_CONFIG_DIR: Deno.env.get("SWAMP_CONFIG_DIR") ??
      home + "/.config/swamp",
    SWAMP_HOME: Deno.env.get("SWAMP_HOME") ?? home + "/.swamp",
    SWAMP_NO_INBOX_NOTICE: "1",
    SWAMP_NO_TELEMETRY: "1",
  };
  async function command(cwd: string, args: string[], expectFailure = false) {
    const result = await new Deno.Command("swamp", {
      cwd,
      signal: AbortSignal.timeout(90000),
      clearEnv: true,
      env,
      args: [...args, "--json"],
      stdin: "null",
    }).output();
    const text = new TextDecoder().decode(result.stdout);
    const err = new TextDecoder().decode(result.stderr);
    for (const v of f.guest.secrets.values()) {
      assert(!text.includes(v) && !err.includes(v), "private CLI output");
    }
    observe?.(args, text, err);
    if (result.success === expectFailure) {
      if (args[0] === "workflow" && args[1] === "run") {
        const report = await command(cwd, [
          "report",
          "get",
          "@swamp/workflow-summary",
          "--workflow",
          args[2],
        ]);
        assert(report.json?.status === "failed", "expected failure report");
      }
      throw new Error(
        "Unexpected CLI status for " + args.slice(0, 3).join(" ") + " (" +
          result.code + ")",
      );
    }
    return JSON.parse(text);
  }
  const cli = async (args: string[], expectFailure = false) => {
    if (args[0] === "workflow" && ["run", "resume"].includes(args[1])) {
      const validation = await command(management, [
        "workflow",
        "validate",
        args[2],
      ]);
      assert(validation.passed);
    }
    return await command(management, args, expectFailure);
  };
  await command(base, [
    "repo",
    "init",
    "management",
    "--tool",
    "none",
    "--no-vault",
  ]);
  await command(base, [
    "repo",
    "init",
    "member",
    "--tool",
    "none",
    "--no-vault",
  ]);
  const src = new URL("../../", import.meta.url);
  // The packages as they ship, without their tests and test rigs.
  const rig =
    /(_test|fixture)\.ts$|^(check_|lab|relay|scenarios|conformance|ssh_harness)/;
  for (
    const pkg of [
      "provider/contract",
      "provider/nox",
      "swamp/serve",
      "swamp/cluster",
    ]
  ) {
    const dest = management + "/extensions/models/" + pkg;
    await Deno.mkdir(dest, { recursive: true });
    for await (const file of Deno.readDir(new URL(pkg + "/", src))) {
      if (!file.name.endsWith(".ts") || rig.test(file.name)) continue;
      await Deno.copyFile(
        new URL(pkg + "/" + file.name, src),
        dest + "/" + file.name,
      );
    }
  }
  await Deno.copyFile(
    new URL("./workflows/cluster-apply.yaml", import.meta.url),
    management + "/workflows/workflow-cluster-apply.yaml",
  );
  await cli([
    "behavior",
    "create",
    "@ehazlett/swamp/cluster",
    "aster-cluster",
    "--global-arg",
    "stateDir=" + f.root,
  ]);
  let installed = false;
  let validated = false;
  f.memberCommand = async (args) => {
    if (!installed) {
      await Deno.mkdir(member + "/extensions/models", { recursive: true });
      await Deno.writeFile(
        member + "/extensions/models/measure.ts",
        f.files.get("behavior")!,
      );
      await Deno.writeFile(
        member + "/workflows/workflow-serve-smoke.yaml",
        f.files.get("workflow")!,
      );
      await command(member, [
        "behavior",
        "create",
        "@ehazlett/swamp/measure",
        measureBehavior,
      ]);
      installed = true;
    }
    if (args[1] === "validate") {
      const result = await command(member, args);
      validated = result.passed;
      return result;
    }
    // Local CLI runs synchronously. Simulate only the detached receipt,
    // then retrieve the real history through a new process by full UUID.
    if (args[1] === "run") {
      assert(validated && args.at(-1) === "--detach");
      validated = false;
      const result = await command(member, args.slice(0, -1));
      return {
        runId: result.id,
        workflowName: result.workflowName,
        detached: true,
      };
    }
    assert(args[1] === "history");
    return await command(member, args);
  };
  return cli;
}
if (import.meta.main) {
  const f = await Fixture.open();
  try {
    const version = await new Deno.Command("swamp", { args: ["--version"] })
      .output();
    assert.equal(
      new TextDecoder().decode(version.stdout).trim(),
      "swamp " + release.version,
    );
    let dispatched = 0;
    const cli = await prepare(f, (args) => {
      if (args[0] === "workflow" && args[1] === "run") dispatched++;
    });
    const proposal = await cli(["behavior", "run", "aster-cluster", "plan"]);
    const fingerprint = proposal.dataArtifacts[0].attributes.fingerprint;
    assert.equal(f.guest.count("POST /vms"), 0);
    const run = async (fp?: string, fail = false) => {
      const r = await cli([
        "workflow",
        "run",
        "cluster-apply",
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
      );
      assert.equal(o.machineId, f.machineId);
      assert.equal(o.memberId, f.memberId);
      assert.equal(o.noxRunId, f.runId);
      assert.equal(o.resolvedVersion, release.version);
    }
    assert.equal(first.providerBinding, second.providerBinding);
    for (const field of ["applyRunId", "smokeRunId", "marker"]) {
      assert.notEqual(first[field], second[field]);
    }
    const stale = await run(fingerprint, true);
    assert.equal(stale.reason, "stale plan");
    await cli([
      "report",
      "get",
      "@swamp/workflow-summary",
      "--workflow",
      "cluster-apply",
    ]);
    const runId = crypto.randomUUID();
    const other = await transition(f.root, "claim", { run: runId });
    assert(other.generation);
    const before = await load(f.root);
    const calls = f.calls.length;
    const resumed = await cli([
      "workflow",
      "resume",
      "cluster-apply",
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
    await cli([
      "report",
      "get",
      "@swamp/workflow-summary",
      "--workflow",
      "cluster-apply",
    ]);
    assert.deepEqual(await load(f.root), before);
    assert.equal(f.calls.length, calls);
    for (
      const op of ["POST /vms", "federation.token.create", "join", "start"]
    ) {
      assert.equal(f.guest.count(op), 1);
    }
    assert.equal(f.guest.count("measure"), 2);
    const dag = f.base + "/management/workflows/workflow-cluster-apply.yaml";
    const valid = await Deno.readTextFile(dag);
    await Deno.writeTextFile(
      dag,
      valid.replace("methodName: claim", "methodName: absent"),
    );
    const previous = dispatched;
    await assert.rejects(() =>
      cli(["workflow", "run", "cluster-apply"])
    );
    assert.equal(dispatched, previous);
    assert.equal(f.calls.length, calls);
    assert.deepEqual(await load(f.root), before);
    console.log(
      "Simulated: two verified CLI applies, two independent measurements, one create, one enrollment. Stale plan and resume refused.",
    );
  } finally {
    await f.close();
  }
}
