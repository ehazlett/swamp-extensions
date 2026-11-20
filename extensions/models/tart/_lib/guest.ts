/**
 * Running commands inside a VM through the Tart Guest Agent (`tart exec`):
 * waiting for the agent, passing environment, and running bootstrap steps in
 * order, each skipped when its `unless` check already holds.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { CommandTimeout } from "../../_lib/command.ts";
import type { TartHost } from "./host.ts";
import type { Tart } from "./tart.ts";

/** Environment variable names a guest command may be given. */
export const EnvName = z.string().regex(
  /^[A-Za-z_][A-Za-z0-9_]*$/,
  "letters, digits, and _, not starting with a digit",
);

/** Environment for a guest command. */
export const Env = z.record(EnvName, z.string()).default({});

/** The shell scripts run under; on both macOS and Linux guests. */
export const Shell = z.string().regex(/^\/[^\0]*$/, "an absolute path")
  .default("/bin/sh");

/** One bootstrap step. */
export const StepSchema = z.object({
  name: z.string().regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,79}$/,
    "letters, digits, spaces, and . _ : -, at most 80",
  ),
  run: z.string().min(1).describe("Script, run with `shell -c`"),
  unless: z.string().min(1).optional().describe(
    "Check script; when it exits 0 the step is already done and is skipped",
  ),
  env: Env.describe(
    "Environment for the step; values show in process lists, so no secrets",
  ),
  shell: Shell,
  timeoutSeconds: z.number().int().min(1).max(86_400).default(1800),
});

/** One bootstrap step, parsed. */
export type Step = z.infer<typeof StepSchema>;

/** Steps, whose names must be unique so their results can be told apart. */
export const StepsSchema = z.array(StepSchema).max(200).superRefine(
  (steps, c) => {
    const seen = new Set<string>();
    for (const [i, s] of steps.entries()) {
      if (seen.has(s.name)) {
        c.addIssue({
          code: "custom",
          message: `step name "${s.name}" is used twice`,
          path: [i, "name"],
        });
      }
      seen.add(s.name);
    }
  },
);

/** How much of each output stream a record keeps. */
export const OUTPUT_BYTES = 16_384;

/** The end of `s`, at most `n` UTF-16 units, marked when cut. */
export function tail(s: string, n = OUTPUT_BYTES): string {
  return s.length <= n ? s : `…${s.slice(s.length - n)}`;
}

/** What a record keeps of a command's output, and whether it was cut. */
export type Kept = {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};

/** The ends of both streams, each flagged when it was cut. */
export function kept(r: { stdout: string; stderr: string }): Kept {
  return {
    stdout: tail(r.stdout),
    stderr: tail(r.stderr),
    stdoutTruncated: r.stdout.length > OUTPUT_BYTES,
    stderrTruncated: r.stderr.length > OUTPUT_BYTES,
  };
}

/** `argv` with `env` set, through `/usr/bin/env`, which every guest has. */
export function withEnv(argv: string[], env: Record<string, string>): string[] {
  const vars = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  if (vars.length === 0) return argv;
  return ["/usr/bin/env", ...vars.map(([k, v]) => `${k}=${v}`), ...argv];
}

/** What one guest command did. */
export type ExecResult = {
  /** The guest's exit code; null when it did not finish in time. */
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
};

/** Run one command in the guest, bounded in time; never throws on its code. */
export async function runInGuest(
  host: TartHost,
  tart: Tart,
  vm: string,
  argv: string[],
  timeoutMs: number,
): Promise<ExecResult> {
  const t0 = host.now().getTime();
  try {
    const r = await tart.exec(vm, argv, timeoutMs);
    return {
      exitCode: r.code,
      timedOut: false,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs: host.now().getTime() - t0,
    };
  } catch (e) {
    if (!(e instanceof CommandTimeout)) throw e;
    return {
      exitCode: null,
      timedOut: true,
      stdout: "",
      stderr: e.message,
      durationMs: host.now().getTime() - t0,
    };
  }
}

/**
 * Wait until the guest agent answers, which it does once the guest has booted
 * far enough. Throws, saying what Tart said last, if it does not in time.
 */
export async function waitForAgent(
  host: TartHost,
  tart: Tart,
  vm: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = host.now().getTime() + timeoutMs;
  let last = "";
  for (;;) {
    const r = await runInGuest(host, tart, vm, ["true"], 15_000);
    if (r.exitCode === 0) return;
    last = (r.stderr.trim() || r.stdout.trim()).slice(-500);
    if (host.now().getTime() >= deadline) break;
    await host.sleep(2000);
  }
  throw new Error(
    `the Tart Guest Agent in VM ${vm} did not answer within ${timeoutMs}ms; the image needs tart-guest-agent (cirruslabs images other than vanilla have it)${
      last ? `; tart exec said: ${last}` : ""
    }`,
  );
}

/** What became of one bootstrap step. */
export type StepResult = {
  name: string;
  status: "ran" | "skipped" | "failed" | "timedOut" | "notRun";
  exitCode: number | null;
  durationMs: number;
} & Kept;

/**
 * Run `steps` in order. A step whose `unless` check exits 0 is skipped; the
 * first that fails or times out stops the rest, which are `notRun`.
 */
export async function runSteps(
  host: TartHost,
  tart: Tart,
  vm: string,
  steps: Step[],
  onStep: (s: Step, r: StepResult) => void = () => {},
): Promise<StepResult[]> {
  const out: StepResult[] = [];
  let stopped = false;
  for (const step of steps) {
    if (stopped) {
      out.push({
        name: step.name,
        status: "notRun",
        exitCode: null,
        durationMs: 0,
        ...kept({ stdout: "", stderr: "" }),
      });
      continue;
    }
    const sh = (script: string) =>
      withEnv([step.shell, "-c", script], step.env);
    const ms = step.timeoutSeconds * 1000;
    let r: StepResult;
    const check = step.unless === undefined
      ? null
      : await runInGuest(host, tart, vm, sh(step.unless), ms);
    if (check?.exitCode === 0) {
      r = {
        name: step.name,
        status: "skipped",
        exitCode: null,
        durationMs: check.durationMs,
        ...kept(check),
      };
    } else {
      const x = await runInGuest(host, tart, vm, sh(step.run), ms);
      r = {
        name: step.name,
        status: x.timedOut ? "timedOut" : x.exitCode === 0 ? "ran" : "failed",
        exitCode: x.exitCode,
        durationMs: x.durationMs + (check?.durationMs ?? 0),
        ...kept(x),
      };
      stopped = r.status !== "ran";
    }
    onStep(step, r);
    out.push(r);
  }
  return out;
}
