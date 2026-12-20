/**
 * The offline controller check. Inside the harness sandbox it starts an sshd
 * and a scratch swamp repo (fixture.ts) and runs every scenario of
 * scenarios.ts against every provider rig. The controller runs in this
 * process, and each call it makes on its swamp context is made inside swamp
 * (relay.ts): the provider and `@swamp/ssh` are real behaviors behind
 * `runModel`. At the end it reads every file the runs left and every line
 * swamp printed for the secrets and for private keys.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-run check_controller.ts [<rig>: <scenario name> ...]
 *
 * It prints one JSON line per scenario and rig. controller_test.ts runs it.
 */
import assert from "node:assert/strict";
import { insideSandbox, sandbox } from "../../provider/contract/ssh_harness.ts";
import { Fixture, openBench } from "./fixture.ts";
import { Relay } from "./relay.ts";
import { type RigKind } from "./rigs.ts";
import { scenarios } from "./scenarios.ts";

export const kinds: RigKind[] = ["nox", "ssh"];
/** Which rigs have a create operation. The scenarios never read this. */
export const hasOperation: Record<RigKind, boolean> = { nox: true, ssh: false };
export const caseName = (kind: RigKind, name: string) => kind + ": " + name;
/** Every scenario that exists for a rig. */
export const allNames = kinds.flatMap((kind) =>
  Object.entries(scenarios)
    .filter(([, s]) => !s.needs || hasOperation[kind])
    .map(([name]) => caseName(kind, name))
);
/** One method execution may cause 100 `runModel` calls. */
export const CALL_BUDGET = 90;

export interface Line {
  name: string;
  ok: boolean;
  ms: number;
  /** The most `runModel` calls one controller method caused. */
  budget?: number;
  error?: string;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile) yield path;
  }
}

async function check(names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const bench = await openBench(base);
  const { repo, sshd, secrets } = bench;
  try {
    await repo.swamp(["behavior", "create", "@test/cluster-relay", "relay"]);
    const printed: string[] = [];
    // What a call may cost: a provider method makes calls of its own.
    let cost = 1;
    const relay = new Relay(
      async (url) => {
        const result = await new Deno.Command("swamp", {
          cwd: repo.dir,
          args: [
            "behavior",
            "run",
            "relay",
            "relay",
            "--input",
            "url=" + url,
            "--json",
          ],
          signal: AbortSignal.timeout(900000),
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        const out = new TextDecoder().decode(result.stdout) +
          new TextDecoder().decode(result.stderr);
        printed.push(out);
        return out;
      },
      (call) =>
        call.op === "runModel" &&
          /^(nox|byo)-\d+$/.test(call.options.definition)
          ? cost
          : call.op === "runModel"
          ? 1
          : 0,
    );
    bench.context = relay.context;
    bench.recycle = () => relay.recycle();

    const leaked = (text: string) =>
      Object.values(secrets).some((value) => text.includes(value));
    // Nothing the runs left holds a secret: swamp's data, logs and reports
    // (with every command @swamp/ssh recorded), what swamp printed, the
    // controller's and serve's journals, the providers' state. The members'
    // private directories and the sshd's key files are the only exceptions.
    const scan = async () => {
      assert(!leaked(printed.join("\n")), "a secret is in swamp's output");
      let files = 0;
      let inRepo = 0;
      for await (const path of walk(base)) {
        if (path === bench.secretsFile || path.startsWith(sshd.dir + "/")) {
          continue;
        }
        if (/\/members\/[^/]+\/root\//.test(path)) continue;
        files++;
        if (path.startsWith(repo.dir + "/.swamp/")) inRepo++;
        const content = new TextDecoder().decode(await Deno.readFile(path));
        assert(!leaked(content), "a secret is in " + path);
      }
      // The sshd's and every worker machine's own key files.
      await repo.audit(base, [sshd.dir, ...bench.machineDirs]);
      return { files, inRepo };
    };

    let failed = false;
    for (const name of names) {
      const kind = kinds.find((k) => name.startsWith(k + ": "))!;
      const scenario = scenarios[name.slice(kind.length + 2)];
      const started = performance.now();
      const line: Line = { name, ok: true, ms: 0 };
      let f: Fixture | undefined;
      try {
        f = await Fixture.open(
          bench,
          kind,
          scenario.entry,
          scenario.owner,
          scenario.workers,
        );
        cost = f.rig.cost;
        await scenario.run(f);
        line.budget = f.budget;
        assert(
          f.budget <= CALL_BUDGET,
          "one method caused " + f.budget + " runModel calls",
        );
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 3000) +
          "\ncalls: " + (f?.calls.slice(-12).join(", ") ?? "");
      }
      try {
        await f?.close();
      } catch (error) {
        line.ok = false;
        line.error ??= String((error as Error).stack ?? error).slice(0, 3000);
      }
      line.ms = Math.round(performance.now() - started);
      if (leaked(JSON.stringify(line))) {
        line.ok = false;
        line.error = "a secret is in a failure";
      }
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
    await relay.stop();
    const { files, inRepo } = await scan();
    // The scan read what swamp recorded, and does find a secret.
    assert(inRepo > 20 && files > 50, "the scan read the repo");
    const leak = repo.dir + "/.swamp/leak";
    await Deno.writeTextFile(leak, "x" + secrets.join + "x");
    assert(leaked(await Deno.readTextFile(leak)));
    await Deno.remove(leak);
    assert.match(await sshd.log(), /Accepted publickey/);
    console.log(JSON.stringify({ scan: true, files, relayRuns: relay.runs }));
    if (failed) Deno.exit(1);
  } finally {
    await sshd.stop();
  }
}

/**
 * Run the cases, each rig's in a sandbox of its own, side by side. One line
 * per case, and one scan line per sandbox.
 */
export async function runCases(names: string[]) {
  const groups = kinds
    .map((kind) => names.filter((name) => name.startsWith(kind + ": ")))
    .filter((group) => group.length > 0);
  const results = await Promise.all(
    groups.map((group) => sandbox(new URL(import.meta.url), group)),
  );
  const lines: (Line | { scan: true })[] = [];
  for (const text of results.flatMap((r) => r.stdout.split("\n"))) {
    try {
      lines.push(JSON.parse(text));
    } catch { /* not a result line */ }
  }
  return {
    code: Math.max(0, ...results.map((r) => r.code)),
    stdout: results.map((r) => r.stdout.trim()).join("\n"),
    stderr: results.map((r) => r.stderr.trim()).join("\n"),
    lines,
    sandboxes: groups.length,
  };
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
