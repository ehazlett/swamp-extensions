/**
 * Test double of the member's swamp CLI and of its measurement, behind the
 * harness sshd: `member_double.ts <member dir> <scope> member|measure [args]`.
 * Every other helper operation goes to serve's `member_fixture.ts` (see the
 * helper script fixture.ts writes).
 *
 * `<member dir>/smoke.json` says what to answer. In `fixed` mode the replies
 * are made here. In `cli` mode the member's commands run the real swamp CLI in
 * a member repo and the measurement is the real one. It has no dependency, so
 * it starts without the module cache.
 */
const [dir, scope, op, ...a] = Deno.args;

export interface SmokeControl {
  mode: "fixed" | "cli";
  workflowId: string;
  workflowName: string;
  /** In place of the reply to `workflow validate`. */
  validate?: unknown;
  /** The digest the smoke run reports. */
  digest: string;
  /** The digest the independent measurement reports, when it differs. */
  measure?: string;
  /** Submitted runs: run ID to challenge. */
  runs: Record<string, string>;
  /** `cli` mode: the member repo, the swamp binary and its environment. */
  repo?: string;
  swamp?: string;
  env?: Record<string, string>;
  installed?: boolean;
  validated?: boolean;
}

function check(condition: unknown): asserts condition {
  if (!condition) {
    console.error("refused");
    Deno.exit(1);
  }
}
const file = dir + "/smoke.json";
const control: SmokeControl = JSON.parse(await Deno.readTextFile(file));
const save = () => Deno.writeTextFile(file, JSON.stringify(control));
const member = JSON.parse(await Deno.readTextFile(dir + "/state.json"));

async function sha256(text: string) {
  const data = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data)).toHex();
}
async function output(command: string, args: string[], cwd?: string) {
  const result = await new Deno.Command(command, {
    args,
    cwd,
    clearEnv: true,
    env: control.env ?? {},
    stdin: "null",
    stderr: "null",
  }).output();
  check(result.success);
  return new TextDecoder().decode(result.stdout);
}
async function cli(args: string[]) {
  const repo = control.repo!;
  if (!control.installed) {
    // What serve put on the member, installed where its repo would have it.
    await Deno.mkdir(repo + "/extensions/models", { recursive: true });
    await Deno.copyFile(
      member.root + "/behavior",
      repo + "/extensions/models/measure.ts",
    );
    await Deno.copyFile(
      member.root + "/workflow",
      repo + "/workflows/workflow-serve-smoke.yaml",
    );
    await output(control.swamp!, [
      "behavior",
      "create",
      "@ehazlett/swamp/measure",
      "serve-measure",
      "--json",
    ], repo);
    control.installed = true;
    await save();
  }
  return JSON.parse(await output(control.swamp!, [...args, "--json"], repo));
}

async function run(): Promise<unknown> {
  check(member.guest.scope === scope && member.accepted);
  if (op === "measure") {
    if (control.mode === "fixed") {
      return { digest: control.measure ?? control.digest };
    }
    const machine = (await Deno.readTextFile("/etc/machine-id")).trim();
    const boot = (await output("/usr/bin/cat", [
      "/proc/sys/kernel/random/boot_id",
    ])).trim();
    return { digest: await sha256(machine + "\n" + boot) };
  }
  check(op === "member");
  // The seven words of the member's connection flags come first.
  const words = a.slice(7);
  check(
    a[0] === "--server" && a[6] === "--json" && words[0] === "workflow",
  );
  const { workflowId, workflowName } = control;
  const info = { workflowId, workflowName };
  switch (words[1]) {
    case "validate": {
      check(words[2] === workflowName);
      if (control.mode === "cli") {
        const result = await cli(words);
        control.validated = result.passed === true;
        await save();
        return result;
      }
      return control.validate ??
        { ...info, passed: true, validations: [{ passed: true }] };
    }
    case "run": {
      check(
        words[2] === workflowName && words[3] === "--input" &&
          words[4].startsWith("challenge=") && words[5] === "--detach",
      );
      const challenge = words[4].slice("challenge=".length);
      if (control.mode === "cli") {
        // The local CLI runs to the end. Only the detached receipt is made
        // up; the history is read by run ID through a new process.
        check(control.validated);
        control.validated = false;
        const result = await cli(words.slice(0, -1));
        control.runs[result.id] = challenge;
        await save();
        return {
          runId: result.id,
          workflowName: result.workflowName,
          detached: true,
        };
      }
      const runId = crypto.randomUUID();
      control.runs[runId] = challenge;
      await save();
      return { ...info, runId, detached: true };
    }
    case "history": {
      check(words[2] === "get" && words[3] in control.runs);
      if (control.mode === "cli") return await cli(words);
      const challenge = control.runs[words[3]];
      return {
        ...info,
        id: words[3],
        inputs: { challenge },
        status: "succeeded",
        jobs: [{
          name: "main",
          status: "succeeded",
          steps: [{
            name: "measure",
            status: "succeeded",
            outputs: { marker: challenge, digest: control.digest },
          }],
        }],
      };
    }
  }
  check(false);
}

if (import.meta.main) {
  check(dir && scope && op);
  console.log(JSON.stringify(await run()));
}
