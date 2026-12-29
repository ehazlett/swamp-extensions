/**
 * The few swamp commands `aster-setup` reads with: the serve's fingerprint,
 * the installed behavior types and the behaviors this swamp has. All of them
 * only read. Each runs in this repository, without serve settings, so it reads
 * the files the serve reads and never reaches a serve.
 */

/** Runs one swamp command. Tests replace it. */
export type Runner = (
  args: string[],
  options: { cwd: string; signal: AbortSignal },
) => Promise<{ code: number; stdout: Uint8Array; stderr?: Uint8Array }>;

/** The environment of a command: this one, without serve settings. */
function childEnv() {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(Deno.env.toObject())) {
    if (/^SWAMP_(SERVE|SERVER)_/.test(name) || name === "SWAMP_REPO_DIR") {
      continue;
    }
    env[name] = value;
  }
  env.SWAMP_NO_TELEMETRY = "1";
  env.SWAMP_NO_INBOX_NOTICE = "1";
  return env;
}

/** Runs `swamp` from PATH. Only {@link behaviorType} reads standard error. */
export const spawnRunner: Runner = async (args, options) => {
  // swamp-quality-ignore deno-command: the serve fingerprint, type catalog and app platform exist only as the swamp CLI
  const result = await new Deno.Command("swamp", {
    args,
    cwd: options.cwd,
    env: childEnv(),
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: options.signal,
  }).output();
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
};

/** A command that failed. Names the command, never holds its output. */
export class CliError extends Error {
  override name = "CliError";
  constructor(readonly command: string, readonly code: number) {
    super("swamp " + command + " failed (exit " + code + ")");
  }
}

/** Run `swamp <args> --json` and return the JSON it printed. */
export async function swampJson(
  runner: Runner,
  cwd: string,
  args: string[],
  timeoutMs = 60000,
): Promise<unknown> {
  const command = args.filter((a) => !a.startsWith("-")).slice(0, 3).join(
    " ",
  );
  const result = await runner([...args, "--json"], {
    cwd,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (result.code !== 0) throw new CliError(command, result.code);
  const text = new TextDecoder().decode(result.stdout);
  const start = text.search(/^[{[]/m);
  try {
    return JSON.parse(start < 0 ? text : text.slice(start));
  } catch {
    throw new CliError(command + " (no JSON)", result.code);
  }
}

/**
 * The type of the behavior of that name, or null when swamp says there is none.
 * Any other failure throws: it says nothing about the behavior. (`behavior
 * list` leaves out the ones a workflow made, as every cluster is.)
 */
export async function behaviorType(
  runner: Runner,
  cwd: string,
  name: string,
): Promise<string | null> {
  const result = await runner(["behavior", "get", name, "--json"], {
    cwd,
    signal: AbortSignal.timeout(60000),
  });
  const text = (b?: Uint8Array) => new TextDecoder().decode(b);
  try {
    if (result.code === 0) {
      const { type } = JSON.parse(text(result.stdout));
      if (typeof type === "string") return type;
    } else {
      const said = text(result.stderr);
      const { error } = JSON.parse(said.slice(said.indexOf("{")));
      if (error === "Behavior not found: " + name) return null;
    }
  } catch {
    // No answer to go by.
  }
  throw new CliError("behavior get " + name, result.code);
}

/** Run `fn` over `items`, at most `limit` at once, keeping their order. */
export async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}
