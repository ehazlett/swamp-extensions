/**
 * The Hub's own federation commands: `swamp serve member …`, run here, on the
 * Hub, as a child process. Nothing here reaches another machine.
 *
 * A Hub whose serve is running holds the writer lease of its datastore, so a
 * local `swamp serve member remove` is refused while it runs. Give `server`
 * (the Hub serve's own address) and every command goes through its API, with
 * the token file the Hub keeps for its own admin. Without `server` the
 * commands run on the repository directly, which only works while no serve
 * holds it.
 *
 * Output is parsed into fixed shapes and nothing else is kept. A command that
 * fails is reported by its error code; for token creation not even the error
 * text is passed on.
 */
import { z } from "npm:zod@4";

/** What swamp accepts as a member name. A leading "-" is also refused here. */
export const memberName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/);
/** A join token's lifetime: minutes, hours or days, at most 30 days. */
export const duration = z.string().regex(/^[1-9][0-9]{0,5}[mhd]$/).refine(
  (value) => {
    const n = Number(value.slice(0, -1));
    const unit = value.slice(-1);
    return n * (unit === "m" ? 1 : unit === "h" ? 60 : 1440) <= 30 * 1440;
  },
  "at most 30d",
);
const path = z.string().regex(/^\/[^\0\n]{0,4095}$/);
/** The Hub serve's own address, http(s) with no path, query or credentials. */
const serverUrl = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return /^(https?|wss?):$/.test(url.protocol) && !url.username &&
      !url.password && !url.search && !url.hash &&
      (url.pathname === "/" || url.pathname === "") &&
      !value.endsWith("?") && !value.endsWith("#");
  } catch {
    return false;
  }
}, "an http(s) or ws(s) origin");

/** The definition's global arguments: where the Hub's commands run. */
export const hubSettings = z.strictObject({
  /** The Hub serve's own address. Needed while the Hub serve runs. */
  server: serverUrl.optional(),
  /** File on the Hub holding a server token with admin rights. */
  tokenFile: path.optional(),
  /** PEM file of the CA the Hub serve's TLS certificate chains to. */
  caCert: path.optional(),
  /** Serve config file, for local commands without `server`. */
  config: path.optional(),
  /** The swamp program. */
  swamp: z.string().regex(/^[A-Za-z0-9_./-]{1,4096}$/).default("swamp"),
  /** How long one command may take. */
  timeoutSec: z.int().min(1).max(600).default(60),
}).superRefine((value, ctx) => {
  if (!value.server && (value.tokenFile || value.caCert)) {
    ctx.addIssue({
      code: "custom",
      message: "tokenFile and caCert apply only with server",
    });
  }
  if (value.server && value.config) {
    ctx.addIssue({
      code: "custom",
      message: "config applies only without server",
    });
  }
});
export type HubSettings = z.infer<typeof hubSettings>;

/** A command that ran and failed, by its code. Never holds command output. */
export class HubError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(
      "swamp serve member: " + code + (detail ? ": " + detail : ""),
    );
  }
}

/** Runs one swamp command. Tests replace it. */
export type Runner = (
  argv: string[],
  options: { cwd: string; env: Record<string, string>; signal: AbortSignal },
) => Promise<{ code: number; stdout: Uint8Array; stderr: Uint8Array }>;

export const spawnRunner: Runner = async (argv, options) => {
  const [program, ...args] = argv;
  // swamp-quality-ignore deno-command: the Hub's federation commands exist only as the swamp CLI
  const result = await new Deno.Command(program, {
    args,
    cwd: options.cwd,
    env: options.env,
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    // swamp prints its banner here, and through a serve also its error. Only
    // the error of a failed command is read, and only its code is kept.
    stderr: "piped",
    signal: options.signal,
  }).output();
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
};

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

/** The JSON document in the output; after a banner line where `banner`. */
function json(bytes: Uint8Array, banner = false): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (banner) {
    const start = text.search(/^\{/m);
    if (start < 0) return undefined;
    text = text.slice(start);
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const failure = z.object({ error: z.string(), code: z.string().optional() });
const code = (value: string | undefined, error: string) =>
  value && /^[a-z0-9_]{1,64}$/.test(value)
    ? value
    // swamp gives no code when it cannot reach the serve at all.
    : /^Could not connect to /.test(error)
    ? "unavailable"
    : "failed";

export class HubCli {
  constructor(
    readonly settings: HubSettings,
    readonly repoDir: string,
    readonly run: Runner = spawnRunner,
  ) {}

  #argv(command: string[], group = ["serve", "member"]) {
    const s = this.settings;
    const where = s.server
      ? [
        "--server",
        s.server,
        ...(s.tokenFile ? ["--token-file", s.tokenFile] : []),
        ...(s.caCert ? ["--ca-cert", s.caCert] : []),
      ]
      : [
        "--repo-dir",
        this.repoDir,
        // Only the federation commands read a serve config.
        ...(s.config && group[0] === "serve" ? ["--config", s.config] : []),
      ];
    return [s.swamp, ...group, ...command, ...where, "--json"];
  }

  /**
   * Run one command and parse its output with `shape`. `quiet` keeps even the
   * error text of a failure out of the error: for commands whose output can
   * hold a secret.
   */
  async call<T extends z.ZodType>(
    command: string[],
    shape: T,
    quiet = false,
    group?: string[],
  ): Promise<z.infer<T>> {
    let result;
    try {
      result = await this.run(this.#argv(command, group), {
        cwd: this.repoDir,
        env: childEnv(),
        signal: AbortSignal.timeout(this.settings.timeoutSec * 1000),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new HubError("timeout");
      }
      throw new HubError("unavailable");
    }
    if (result.code !== 0) {
      // The error is on stdout when run locally, on stderr through a serve.
      const f = failure.safeParse(
        json(result.stdout) ?? json(result.stderr, true),
      );
      if (!f.success) throw new HubError("failed");
      const detail = quiet ? undefined : f.data.error.slice(0, 400);
      throw new HubError(code(f.data.code, f.data.error), detail);
    }
    const parsed = json(result.stdout);
    if (parsed === undefined) throw new HubError("unreadable-output");
    const out = shape.safeParse(parsed);
    // A shape mismatch says nothing of what was there.
    if (!out.success) throw new HubError("unexpected-output");
    return out.data;
  }
}

const time = z.iso.datetime();
/** A join token as swamp lists it. There is no plaintext in a listing. */
export const tokenState = z.object({
  memberName,
  state: z.enum(["unused", "used", "revoked", "expired"]),
  createdAt: time,
  expiresAt: time,
  usedAt: time.optional(),
  revokedAt: time.optional(),
  memberId: z.string().optional(),
  admittedAt: time.optional(),
}).transform((t) => ({
  memberName: t.memberName,
  state: t.state,
  createdAt: t.createdAt,
  expiresAt: t.expiresAt,
  usedAt: t.usedAt ?? null,
  revokedAt: t.revokedAt ?? null,
  memberId: t.memberId ?? null,
}));
/** A join token as this package records it. */
// swamp-quality-ignore credentials-sensitive-field: token state and times; never the token
export const tokenView = z.strictObject({
  memberName,
  state: z.enum(["unused", "used", "revoked", "expired"]),
  createdAt: time,
  expiresAt: time,
  usedAt: time.nullable(),
  revokedAt: time.nullable(),
  memberId: z.string().nullable(),
});
export type TokenState = z.infer<typeof tokenView>;

/** `token create`: the one output that holds a secret. */
export const minted = z.object({
  token: tokenState,
  // swamp-quality-ignore credentials-sensitive-field: parsed in memory and put in the vault, never in a record
  joinToken: z.string().regex(/^[\x21-\x7e]{16,4096}$/),
});
export const tokenList = z.object({ tokens: z.array(tokenState) });
export const revoked = z.object({ token: tokenState });

const instance = z.object({
  instanceId: z.string(),
  lastSeenAt: time,
  runtime: z.object({
    startedAt: time.optional(),
    ready: z.boolean().optional(),
  }).nullish(),
});
/**
 * A member as swamp shows it. The fingerprint is swamp's own allowlist of
 * facts a serve reports about itself; it is kept as it is.
 */
export const member = z.object({
  memberId: z.string(),
  name: z.string(),
  role: z.enum(["hub", "member"]),
  status: z.string(),
  joinedAt: time.optional(),
  removedAt: time.optional(),
  fingerprint: z.record(z.string(), z.unknown()).optional(),
  live: z.object({
    lastSeenAt: time.nullish(),
    instances: z.array(instance),
  }).optional(),
}).transform((m) => ({
  memberId: m.memberId,
  name: m.name,
  role: m.role,
  status: m.status,
  joinedAt: m.joinedAt ?? null,
  removedAt: m.removedAt ?? null,
  lastSeenAt: m.live?.lastSeenAt ?? null,
  fingerprint: m.fingerprint ?? null,
  instances: (m.live?.instances ?? []).map((i) => ({
    instanceId: i.instanceId,
    lastSeenAt: i.lastSeenAt,
    startedAt: i.runtime?.startedAt ?? null,
    ready: i.runtime?.ready ?? null,
  })),
}));
export type Member = z.infer<typeof member>;
export const memberList = z.object({ members: z.array(member), now: time });
export const memberGet = z.object({ member, now: time.optional() });
