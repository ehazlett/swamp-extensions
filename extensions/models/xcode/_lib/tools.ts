/**
 * Running Apple's tools: bounded in time, stopped when the run is cancelled,
 * logged line by line with secrets hidden.
 *
 * @module
 */
import { refuse } from "./args.ts";

/** The logger swamp hands a method. */
export type Logger = {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
};

/** The programs run, by full path: a worker's PATH is not the user's. */
export const bin = {
  chmod: "/bin/chmod",
  cp: "/bin/cp",
  df: "/bin/df",
  du: "/usr/bin/du",
  git: "/usr/bin/git",
  pkill: "/usr/bin/pkill",
  swift: "/usr/bin/swift",
  xcodebuild: "/usr/bin/xcodebuild",
  xcodeSelect: "/usr/bin/xcode-select",
  xcrun: "/usr/bin/xcrun",
};

/** How long a tool has to end after SIGTERM. */
export const grace = { ms: 10_000 };

export type Redact = (s: string) => string;

/** The shortest run of a secret's first characters that is hidden. */
const PREFIX = 8;

/**
 * Hides each secret, as it is and as JSON, and every run of 8 or more of its
 * first characters: XCUITest logs typed text cut short.
 */
export function redactor(secrets: string[]): Redact {
  const all = new Set<string>();
  for (const s of secrets) {
    for (const line of [s, ...s.split(/\r?\n/)]) {
      if (line.length < PREFIX) continue;
      all.add(line).add(JSON.stringify(line).slice(1, -1));
    }
  }
  const longest = [...all].sort((a, b) => b.length - a.length);
  return (text) => {
    for (const s of longest) {
      const first = s.slice(0, PREFIX);
      let out = "", from = 0;
      for (let at; (at = text.indexOf(first, from)) >= 0;) {
        let n = PREFIX;
        while (n < s.length && text[at + n] === s[n]) n++;
        out += text.slice(from, at) + "[redacted]";
        from = at + n;
      }
      text = out + text.slice(from);
    }
    return text;
  };
}

/** What every tool of a run shares. */
export type Tools = {
  env: Record<string, string>;
  timeoutMinutes: number;
  signal?: AbortSignal;
  log: Logger;
  redact: Redact;
  /** Gets each line of output, redacted. */
  onLine?: (line: string) => void;
};

async function lines(
  stream: ReadableStream<Uint8Array>,
  each: (line: string) => void,
): Promise<void> {
  let rest = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop()!;
    parts.forEach(each);
  }
  if (rest) each(rest);
}

/**
 * Run one program, its arguments as an array. Output is logged; with
 * `capture`, standard output is returned instead. When the time is up or the
 * run is cancelled it gets SIGTERM, then SIGKILL. Fails if the program does,
 * with its last lines.
 */
export async function run(
  name: string,
  cmd: string,
  args: string[],
  t: Tools,
  opts: { capture?: boolean; env?: Record<string, string> } = {},
): Promise<string> {
  if (t.signal?.aborted) refuse(`${name} was not started: cancelled`);
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: no swamp primitive runs Xcode's tools
    child = new Deno.Command(cmd, {
      args,
      env: { ...t.env, ...opts.env },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (e) {
    refuse(`${name} could not start: ${t.redact((e as Error).message)}`);
  }
  let why = "";
  let killer: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: Deno.Signal) => {
    try {
      child.kill(signal);
    } catch { /* already gone */ }
  };
  const stop = (reason: string) => {
    if (why) return;
    why = reason;
    kill("SIGTERM");
    killer = setTimeout(() => kill("SIGKILL"), grace.ms);
  };
  const timer = setTimeout(
    () => stop(`did not finish in ${t.timeoutMinutes} minutes`),
    t.timeoutMinutes * 60_000,
  );
  const cancelled = () => stop("was cancelled");
  t.signal?.addEventListener("abort", cancelled);
  const tail: string[] = [];
  const say = (raw: string) => {
    const line = t.redact(raw);
    t.log.info("{line}", { line });
    t.onLine?.(line);
    tail.push(line);
    if (tail.length > 20) tail.shift();
  };
  try {
    let text = "";
    const [status] = await Promise.all([
      child.status,
      opts.capture
        ? new Response(child.stdout).text().then((s) => void (text = s))
        : lines(child.stdout, say),
      lines(child.stderr, say),
    ]);
    if (why) refuse(`${name} ${why}`);
    if (!status.success) {
      refuse(
        `${name} failed (exit ${status.code}); its last lines:\n${
          tail.join("\n")
        }`,
      );
    }
    return text;
  } finally {
    clearTimeout(timer);
    clearTimeout(killer);
    t.signal?.removeEventListener("abort", cancelled);
  }
}

/** Run a program for the JSON it prints. */
export async function runJson<T>(
  name: string,
  cmd: string,
  args: string[],
  t: Tools,
): Promise<T> {
  const text = await run(name, cmd, args, t, { capture: true });
  try {
    return JSON.parse(text) as T;
  } catch {
    refuse(`${name} did not print JSON`);
  }
}

/** The tools as cleanup uses them: a cancelled run still cleans up. */
export const forCleanup = (t: Tools): Tools => ({
  ...t,
  signal: undefined,
  timeoutMinutes: Math.min(t.timeoutMinutes, 5),
});
