/**
 * `@ehazlett/swamp/worker`: one swamp worker on a machine reached over SSH,
 * enrolled with a serve (the member) reached over SSH too. It takes two SSH
 * targets, the shape of the provider contract, and knows no provider.
 *
 * - Everything without a secret goes through `@swamp/ssh`: the fixed scripts
 *   of worker_script.ts (on the worker) and member_script.ts (on the member)
 *   with checked arguments, and the unit and CA files (`copy`, digest
 *   checked).
 * - The two tokens a worker holds, its enrollment token and its server access
 *   token, go only through serve's secret delivery (../serve/deliver.ts):
 *   made on the member by swamp, read from its standard output over `ssh`
 *   itself, and streamed into 0600 files in the worker's 0700 `secrets`
 *   directory. No token is an argument, a workflow input, an output, a record
 *   or a log line.
 *
 * One definition per worker: its settings are the global arguments.
 */
import { z } from "npm:zod@4";
import {
  type SshTarget,
  sshTarget,
  vaultRef,
} from "../../provider/contract/contract.ts";
import {
  type DeliverSecret,
  type Remote,
  type RemoteFile,
  sshRemote,
} from "../serve/remote.ts";
import {
  capture,
  DeliveryError,
  sshDeliverSecret,
  vaultValue,
} from "../serve/deliver.ts";
import { defaultHubRelease, hubRelease } from "../serve/hub.ts";
import { hubScript } from "../serve/hub_script.ts";
import { workerScript } from "./worker_script.ts";
import { memberScript, memberSecretArgv, secretOps } from "./member_script.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().regex(/^(\/(?!\.\.?(\/|$))[A-Za-z0-9._-]+)+$/)
  .max(200);
const account = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
const unitName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
/** The worker's name: its enrollment token's and its principal's. */
export const workerName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const labelKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/);
const labelValue = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/);
/** A swamp duration: 30m, 24h, 30d. */
const duration = z.string().regex(/^[1-9][0-9]{0,3}[mhd]$/);
const host = z.string().regex(
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*|((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9]))$/,
);
const portPart = "(:([1-9][0-9]{0,4}))?";
/** The member's serve as the worker dials it: TLS only. */
const connectUrl = z.string().regex(
  new RegExp("^wss://[a-z0-9.-]{1,253}" + portPart + "$"),
).refine((u) => {
  const m = /^wss:\/\/([a-z0-9.-]+)(:([0-9]+))?$/.exec(u);
  return m !== null && host.safeParse(m[1]).success &&
    (m[3] === undefined || Number(m[3]) <= 65535);
});
/** The member's own serve, from the member: loopback HTTPS only. */
const localServer = z.string().regex(
  new RegExp("^https://(localhost|127\\.0\\.0\\.1)" + portPart + "$"),
);
const pem = z.string().regex(
  /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?(-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?)*$/,
).max(32768);

/**
 * The member: the serve the worker enrolls with, and how to run swamp's
 * worker commands on it. The paths default to `@ehazlett/swamp/serve`'s
 * member layout under `root`.
 */
export const memberSettings = z.strictObject({
  target: sshTarget,
  /** Run as root through `sudo -n` (a cloud image's default user). */
  sudo: z.boolean().default(false),
  /** The account swamp runs as there: the serve's own. */
  account: account.default("swamp"),
  root: absolute.default("/var/lib/swamp-serve"),
  /** Default `<root>/swamp`. */
  binary: absolute.optional(),
  /** `HOME`, `SWAMP_HOME`, `SWAMP_CONFIG_DIR`: `<root>`, `<root>/home`, `<root>/config`. */
  home: absolute.optional(),
  swampHome: absolute.optional(),
  configDir: absolute.optional(),
  /** The account's Swamp Club key file (`SWAMP_API_KEY_FILE`). `false`: none. */
  clubFile: z.union([absolute, z.literal(false)]).optional(),
  /** A file holding the account's sign-in token (`SWAMP_SIGNIN_TOKEN`). `false`: none. */
  signinFile: z.union([absolute, z.literal(false)]).optional(),
  /** A local admin token file of the member's serve. Default `<root>/admin`. */
  tokenFile: absolute.optional(),
  /** The CA of the serve's certificate, on the member. Default `<root>/ca`. */
  caCert: absolute.optional(),
  server: localServer.default("https://localhost:9443"),
});
export type MemberSettings = z.infer<typeof memberSettings>;

/** Where things go on the worker. The defaults are for a real host. */
export const workerLayout = z.strictObject({
  root: absolute.default("/var/lib/swamp-worker"),
  owner: account.default("swamp-worker"),
  binary: absolute.default("/usr/local/bin/swamp"),
  unit: unitName.default("swamp-worker"),
  unitDir: absolute.default("/etc/systemd/system"),
  sudo: z.boolean().default(false),
});
export type WorkerLayout = z.infer<typeof workerLayout>;

export const workerSettings = z.strictObject({
  target: sshTarget,
  name: workerName,
  /** Scheduling labels, bound into the token: the worker cannot change them. */
  labels: z.record(labelKey, labelValue).refine((l) =>
    Object.keys(l).length <= 16
  ).default({}),
  /** The member's serve as the worker reaches it: `wss://<address>:<port>`. */
  url: connectUrl,
  /** The CA that signed the member serve's certificate. Not a secret. */
  ca: z.union([z.strictObject({ pem }), vaultRef]),
  release: hubRelease.default(defaultHubRelease),
  layout: workerLayout.default(workerLayout.parse({})),
  member: memberSettings,
  /** Lifetime of both tokens; a hard deadline for the enrollment one. */
  tokenDuration: duration.default("30d"),
  /** How long a drain may take before systemd kills the worker. */
  drainTimeoutSec: z.int().min(10).max(86400).default(900),
  concurrency: z.int().min(1).max(64).default(1),
});
export type WorkerSettings = z.infer<typeof workerSettings>;
export type WorkerSettingsInput = z.input<typeof workerSettings>;

/** The member's paths, with the serve layout's defaults filled in. */
export function memberPaths(m: MemberSettings) {
  const r = m.root;
  const opt = (v: string | false | undefined, d: string) =>
    v === false ? "-" : v ?? d;
  return {
    binary: m.binary ?? r + "/swamp",
    home: m.home ?? r,
    swampHome: m.swampHome ?? r + "/home",
    configDir: m.configDir ?? r + "/config",
    clubFile: opt(m.clubFile, r + "/club"),
    signinFile: opt(m.signinFile, r + "/signin"),
    tokenFile: m.tokenFile ?? r + "/admin",
    caCert: m.caCert ?? r + "/ca",
  };
}

const files = (l: WorkerLayout) => ({
  token: l.root + "/secrets/token",
  serverToken: l.root + "/secrets/server-token",
  ca: l.root + "/ca.pem",
  cache: l.root + "/cache",
});

const labelArgs = (labels: Record<string, string>) =>
  Object.entries(labels).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) =>
    k + "=" + v
  );

/** The worker's systemd unit. */
export function workerUnit(s: WorkerSettings) {
  const l = s.layout;
  const f = files(l);
  const exec = [
    l.binary,
    "worker",
    "connect",
    s.url,
    "--token-file",
    f.token,
    "--server-token-file",
    f.serverToken,
    "--cache-dir",
    f.cache,
    "--ca-cert",
    f.ca,
    "--concurrency",
    String(s.concurrency),
    ...labelArgs(s.labels).flatMap((x) => ["--label", x]),
  ];
  return [
    "[Unit]",
    "Description=swamp worker " + s.name,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "User=" + l.owner,
    "Group=" + l.owner,
    "WorkingDirectory=" + l.root,
    "Environment=HOME=" + l.root,
    "Environment=SWAMP_HOME=" + l.root + "/home",
    "Environment=SWAMP_CONFIG_DIR=" + l.root + "/home/config",
    "Environment=SWAMP_NO_TELEMETRY=1",
    "ExecStart=" + exec.join(" "),
    // One SIGTERM to the worker, which drains its dispatches, then the rest
    // of the group only if it outlives the drain timeout.
    "KillMode=mixed",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=" + s.drainTimeoutSec,
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ReadWritePaths=" + l.root,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

async function sha256(data: Uint8Array | string) {
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data;
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  ).toHex();
}

const scalar = z.union([z.string(), z.boolean(), z.number(), z.null()]);
const step = z.strictObject({
  step: z.string(),
  result: z.record(z.string(), scalar),
});
const phases = [
  "installed",
  "token",
  "connected",
  "health",
  "drained",
  "rotated",
  "removed",
  "revoked",
] as const;
/** What a run did. Nothing here is secret. */
export const workerRecord = z.strictObject({
  worker: z.string(),
  host: z.string(),
  phase: z.enum(phases),
  /** False when the run ended short of its goal; `reason` says why. */
  ok: z.boolean(),
  reason: z.string().optional(),
  release: z.string(),
  machineId: z.string().nullable(),
  files: z.array(z.strictObject({ path: z.string(), sha256: hash })),
  /** Delivered tokens: where, the digest of the bytes, how it was made. */
  secrets: z.array(z.strictObject({
    path: z.string(),
    sha256: hash,
    source: z.enum(["minted", "revealed", "rotated"]),
  })),
  summary: z.record(z.string(), scalar),
  steps: z.array(step),
});
export type WorkerRecord = z.infer<typeof workerRecord>;
/** The data name of a record: what was done, and on which machine. */
export const recordName = (r: Pick<WorkerRecord, "phase" | "host">) =>
  r.phase + "-" + r.host;

export interface WorkerRuntime {
  remote: Remote;
  deliver: DeliverSecret;
  /**
   * Run a command on the member over `ssh` itself and return its standard
   * output: a secret. serve's `capture` with the member's key.
   */
  capture(target: SshTarget, argv: string[], timeoutMs: number): Promise<
    Uint8Array
  >;
  /** A vault value read at use (the CA, when it is in a vault). */
  secret(ref: { vault: string; key: string }): Promise<string>;
  /** One deadline for the whole run, in ms. */
  timeoutMs?: number;
  /** Seconds between polls; tests may shorten it. */
  pollMs?: number;
}

export class WorkerStepError extends Error {
  constructor(readonly step: string, readonly reason: string) {
    super("worker step " + step + " failed: " + reason);
  }
}

const reply = z.record(z.string(), scalar);
const safeArg = /^[A-Za-z0-9/._:=+@-]{1,300}$/;

/** A member's token, as `swamp worker token list` describes it: no secret. */
// swamp-quality-ignore credentials-sensitive-field
const tokenRow = z.looseObject({
  name: z.string(),
  state: z.string(),
  effectiveState: z.string().optional(),
  expiresAt: z.string().optional(),
  maxEnrollments: z.union([z.number(), z.string()]).optional(),
  labels: z.record(z.string(), z.string()).optional(),
  bindings: z.array(z.looseObject({ machineId: z.string() })).optional(),
});
const workerRow = z.looseObject({
  name: z.string(),
  status: z.string(),
  labels: z.record(z.string(), z.string()).optional(),
  lastSeenAt: z.string().optional(),
});
const serverRow = z.looseObject({
  name: z.string(),
  state: z.string(),
  effectiveState: z.string().optional(),
  principalId: z.string(),
  createdAt: z.string().optional(),
  expiresAt: z.string().optional(),
});
type ServerRow = z.infer<typeof serverRow>;

const live = (
  row: { state: string; effectiveState?: string },
) => (row.effectiveState ?? row.state);

class Run {
  readonly steps: WorkerRecord["steps"] = [];
  readonly files: WorkerRecord["files"] = [];
  readonly secrets: WorkerRecord["secrets"] = [];
  readonly summary: WorkerRecord["summary"] = {};
  machineId: string | null = null;
  readonly #until: number;
  constructor(readonly s: WorkerSettings, readonly rt: WorkerRuntime) {
    this.#until = performance.now() + (rt.timeoutMs ?? 900000);
  }
  remaining() {
    const ms = Math.ceil(this.#until - performance.now());
    if (ms <= 0) throw new WorkerStepError("deadline", "timeout");
    return ms;
  }
  seconds(reserve = 15) {
    return Math.max(1, Math.floor(this.remaining() / 1000) - reserve);
  }
  get l() {
    return this.s.layout;
  }
  get m() {
    return this.s.member;
  }
  async #exec(
    where: "worker" | "member",
    name: string,
    argv: string[],
    sudo: boolean,
  ) {
    const target = where === "worker" ? this.s.target : this.m.target;
    try {
      return await this.rt.remote.exec(target, argv, this.remaining(), {
        sudo,
      });
    } catch {
      throw new WorkerStepError(name, "command");
    }
  }
  #check(name: string, args: string[]) {
    for (const a of args) {
      // Every argument is a value checked above; none holds a quote or space.
      if (!safeArg.test(a)) throw new WorkerStepError(name, "argument");
    }
  }
  #parse(name: string, stdout: string): unknown {
    try {
      return JSON.parse(stdout);
    } catch {
      throw new WorkerStepError(name, "reply");
    }
  }
  /** One operation of worker_script.ts (or serve-hub's `binary`). */
  async op(name: string, ...args: string[]) {
    this.#check(name, args);
    const script = name === "binary" ? hubScript : workerScript;
    const stdout = await this.#exec(
      "worker",
      name,
      ["/bin/sh", "-c", script, "swamp-worker", name, ...args],
      this.l.sudo,
    );
    const parsed = reply.safeParse(this.#parse(name, stdout));
    if (!parsed.success) throw new WorkerStepError(name, "reply");
    if (typeof parsed.data.error === "string") {
      throw new WorkerStepError(name, parsed.data.error);
    }
    this.steps.push({ step: name, result: parsed.data });
    return parsed.data;
  }
  memberArgv(name: string, args: string[], secret = false) {
    const p = memberPaths(this.m);
    const all = [
      name,
      this.m.account,
      p.binary,
      this.m.server,
      p.tokenFile,
      p.caCert,
      p.home,
      p.swampHome,
      p.configDir,
      p.clubFile,
      p.signinFile,
      ...args,
    ];
    this.#check("member " + name, all);
    if (secret) return memberSecretArgv(all);
    return ["/bin/sh", "-c", memberScript, "swamp-worker-member", ...all];
  }
  /**
   * One metadata operation of member_script.ts. Never a secret one. The
   * member's serve rate-limits bursts of connections from one address, and
   * its CLI then reports a failed sign-in: every operation is safe to repeat
   * and is tried again, up to three more times, after 2, 5 and 10 s. A refusal for rights or sign-in is final.
   */
  async member(name: string, ...args: string[]): Promise<unknown> {
    if ((secretOps as readonly string[]).includes(name)) {
      throw new WorkerStepError("member " + name, "secret");
    }
    const waits = [2000, 5000, 10000];
    for (let attempt = 0;; attempt++) {
      const stdout = await this.#exec(
        "member",
        "member " + name,
        this.memberArgv(name, args),
        this.m.sudo,
      );
      const parsed = this.#parse("member " + name, stdout);
      const refused = z.object({ error: z.string() }).safeParse(parsed);
      if (!refused.success) return parsed;
      const final = ["unauthorized", "not-signed-in", "user", "operation"]
        .includes(refused.data.error);
      const wait = waits[attempt];
      if (final || wait === undefined || this.remaining() < wait + 20000) {
        throw new WorkerStepError("member " + name, refused.data.error);
      }
      this.steps.push({
        step: "member " + name,
        result: { retry: attempt + 1, error: refused.data.error },
      });
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  async token(): Promise<z.infer<typeof tokenRow> | undefined> {
    const rows = z.array(tokenRow).safeParse(await this.member("tokens"));
    if (!rows.success) throw new WorkerStepError("member tokens", "reply");
    const row = rows.data.find((r) => r.name === this.s.name);
    this.steps.push({
      step: "member tokens",
      result: row
        ? {
          state: live(row),
          expiresAt: row.expiresAt ?? null,
          bindings: row.bindings?.length ?? 0,
        }
        : { state: "absent" },
    });
    return row;
  }
  async worker(): Promise<z.infer<typeof workerRow> | undefined> {
    const parsed = z.object({ workers: z.array(workerRow) }).safeParse(
      await this.member("workers"),
    );
    if (!parsed.success) throw new WorkerStepError("member workers", "reply");
    return parsed.data.workers.find((w) => w.name === this.s.name);
  }
  /** The server tokens of this worker's principal that still work. */
  async serverTokens(): Promise<ServerRow[]> {
    const rows = z.array(serverRow).safeParse(await this.member("servers"));
    if (!rows.success) throw new WorkerStepError("member servers", "reply");
    const mine = rows.data.filter((r) =>
      r.principalId === principal(this.s) && live(r) === "active"
    ).sort((a, b) => (a.createdAt ?? "") < (b.createdAt ?? "") ? -1 : 1);
    this.steps.push({
      step: "member servers",
      result: {
        active: mine.length,
        newest: mine.at(-1)?.name ?? null,
        expiresAt: mine.at(-1)?.expiresAt ?? null,
      },
    });
    return mine;
  }
  /**
   * A token made on the member, streamed into a file on the worker. Neither
   * the member's output nor the token passes through `@swamp/ssh`.
   */
  async deliverFrom(
    op: typeof secretOps[number],
    args: string[],
    path: string,
    source: WorkerRecord["secrets"][number]["source"],
    /** The digest of the file already there: the same bytes are not sent. */
    present?: string,
  ): Promise<boolean> {
    const argv = [
      ...(this.m.sudo ? ["sudo", "-n", "--"] : []),
      ...this.memberArgv(op, args, true),
    ];
    let data: Uint8Array | undefined;
    try {
      try {
        data = await this.rt.capture(this.m.target, argv, this.remaining());
      } catch (error) {
        throw new WorkerStepError(
          "token " + op,
          error instanceof DeliveryError ? error.code : "source-failed",
        );
      }
      const digest = await sha256(data);
      if (digest === present) return false;
      try {
        await this.rt.deliver(
          this.s.target,
          { path, mode: "0600", owner: this.l.owner },
          data,
          this.remaining(),
          this.l.sudo ? { sudo: true } : undefined,
        );
      } catch (error) {
        throw new WorkerStepError(
          "deliver " + path.slice(path.lastIndexOf("/") + 1),
          error instanceof DeliveryError ? error.code : "failed",
        );
      }
      this.secrets.push({ path, sha256: digest, source });
      return true;
    } finally {
      data?.fill(0);
    }
  }
  /** A file that holds no secret, into the worker's private directory. */
  async put(path: string, content: string) {
    const data = new TextEncoder().encode(content);
    const file: RemoteFile = { path, mode: "0600", owner: this.l.owner };
    try {
      if (this.l.sudo) {
        // @swamp/ssh copies as the login user: under sudo the bytes go the
        // way secrets do, as root, written as the owner.
        await this.rt.deliver(this.s.target, file, data, this.remaining(), {
          sudo: true,
          limit: 1024 * 1024,
        });
      } else {
        await this.rt.remote.copy(this.s.target, file, data, this.remaining());
      }
    } catch {
      throw new WorkerStepError("copy " + path, "copy");
    }
    const digest = await sha256(data);
    this.files.push({ path, sha256: digest });
    return digest;
  }
  async verify(member = false) {
    try {
      await this.rt.remote.verify(this.s.target);
    } catch {
      throw new WorkerStepError("verify", "target");
    }
    if (!member) return;
    try {
      await this.rt.remote.verify(this.m.target);
    } catch {
      throw new WorkerStepError("verify", "member");
    }
  }
  probe() {
    const l = this.l;
    return this.op("probe", l.root, l.owner, l.binary, l.unitDir, l.unit);
  }
  async sleep() {
    const ms = Math.min(this.rt.pollMs ?? 2000, this.remaining());
    await new Promise((r) => setTimeout(r, ms));
  }
  /** Wait until the member lists the worker connected (idle or busy). */
  async connected(seconds = 90) {
    const until = performance.now() + seconds * 1000;
    for (;;) {
      const w = await this.worker();
      if (w && (w.status === "idle" || w.status === "busy")) {
        this.steps.push({
          step: "member workers",
          result: { status: w.status, lastSeenAt: w.lastSeenAt ?? null },
        });
        return w;
      }
      if (this.remaining() < 20000 || performance.now() > until) {
        throw new WorkerStepError("connect", await this.unconnected());
      }
      await this.sleep();
    }
  }
  /**
   * Why the worker did not connect, as far as its machine can tell: whether
   * a plain TCP connection reaches the serve from there. A network that lets
   * nothing through unasked, or a firewall, looks like this.
   */
  private async unconnected() {
    const url = new URL(this.s.url.replace(/^wss:/, "https:"));
    const host = url.hostname;
    const port = url.port || "443";
    const reach = await this.op("reach", host, port).then((r) => r.reach)
      .catch(() => "unknown");
    return reach === "timeout" || reach === "refused"
      ? "worker machine cannot reach the serve at " + host + ":" + port +
        " (" + reach + ")"
      : "not-connected";
  }
  /**
   * The new server token is taken and the one from before is not, asked from
   * the worker's machine; the old file then goes. `none`: it had no other.
   */
  async refusal() {
    const url = this.s.url.replace(/^wss:/, "https:") + "/api/v1/health";
    for (let attempt = 0;; attempt++) {
      const r = await this.op("refusal", this.l.root, this.l.owner, url);
      this.summary.newServerToken = String(r.now);
      this.summary.oldServerToken = String(r.old);
      if (r.now === "accepted" && (r.old === "refused" || r.old === "none")) {
        return;
      }
      if (attempt === 4) {
        throw new RecordedFailure(this.record(
          "rotated",
          false,
          r.old === "accepted" ? "old-token-accepted" : "tokens-unclear",
        ));
      }
      await this.sleep();
    }
  }
  record(phase: WorkerRecord["phase"], ok = true, reason?: string) {
    return workerRecord.parse({
      worker: this.s.name,
      host: this.s.target.host,
      phase,
      ok,
      ...(reason ? { reason } : {}),
      release: this.s.release.version,
      machineId: this.machineId,
      files: this.files,
      secrets: this.secrets,
      summary: this.summary,
      steps: this.steps,
    });
  }
}

/** The principal of the worker's server access token. */
export const principal = (s: WorkerSettings) => "worker:" + s.name;

/** An error a run ends with after its record is written. */
export class RecordedFailure extends Error {
  constructor(readonly record: WorkerRecord) {
    super("worker " + record.phase + " failed: " + record.reason);
  }
}

function settingsOf(input: unknown): WorkerSettings {
  const parsed = workerSettings.safeParse(input);
  if (!parsed.success) throw new WorkerStepError("settings", "invalid");
  const s = parsed.data;
  // As for secret delivery: root, the service account itself, or sudo.
  if (
    !s.layout.sudo && s.target.user !== "root" &&
    s.target.user !== s.layout.owner
  ) throw new WorkerStepError("settings", "user");
  if (
    !s.member.sudo && s.member.target.user !== "root" &&
    s.member.target.user !== s.member.account
  ) throw new WorkerStepError("settings", "member-user");
  return s;
}

function expectInstalled(
  probe: Record<string, z.infer<typeof scalar>>,
  s: WorkerSettings,
) {
  if (
    probe.root !== s.layout.owner + ":700" ||
    probe.secrets !== s.layout.owner + ":700"
  ) throw new WorkerStepError("probe", "not-installed");
}

/**
 * Install or bring up to date: the pinned binary (checked by digest), the
 * service account and its directories (the cache dir keeps the machine id
 * the token binds to), the CA and the unit. Starts nothing. An unchanged
 * run changes nothing.
 */
export async function install(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  const l = s.layout;
  const r = s.release;
  await run.verify();
  const probe = await run.probe();
  if (probe.arch !== "x86_64") throw new WorkerStepError("probe", "arch");
  if ((probe.uid === 0) !== (s.target.user === "root" || l.sudo)) {
    throw new WorkerStepError("probe", "user");
  }
  await run.op(
    "binary",
    r.url,
    r.archive,
    String(r.archiveSize),
    r.binary,
    String(r.binarySize),
    r.version,
    l.binary,
  );
  await run.op("account", l.owner, l.root);
  let ca: string;
  if ("pem" in s.ca) ca = s.ca.pem;
  else {
    try {
      ca = await rt.secret(s.ca);
    } catch {
      throw new WorkerStepError("ca", "vault");
    }
    if (!pem.safeParse(ca).success) throw new WorkerStepError("ca", "invalid");
  }
  const f = files(l);
  const caSha = await sha256(ca);
  if (probe.ca === caSha) run.files.push({ path: f.ca, sha256: caSha });
  else await run.put(f.ca, ca);
  const unit = workerUnit(s);
  const unitSha = await sha256(unit);
  const unitPath = l.unitDir + "/" + l.unit + ".service";
  if (probe.unit !== unitSha) {
    await run.put(l.root + "/" + l.unit + ".service", unit);
    run.files.pop();
  }
  const installed = await run.op("unit", l.root, l.unitDir, l.unit, unitSha);
  run.files.push({ path: unitPath, sha256: unitSha });
  run.summary.binary = String(
    run.steps.find((x) => x.step === "binary")?.result.binary,
  );
  run.summary.unit = String(installed.unit);
  run.summary.ca = probe.ca === caSha ? "kept" : "copied";
  run.machineId = typeof probe.machineId === "string" &&
      probe.machineId !== "none"
    ? probe.machineId
    : null;
  return run.record("installed");
}

const sameLabels = (a: Record<string, string>, b: Record<string, string>) =>
  JSON.stringify(labelArgs(a)) === JSON.stringify(labelArgs(b));

/**
 * Put the worker's two tokens in place: the enrollment token (single
 * machine, the configured lifetime, the labels bound) and the server access
 * token of principal `worker:<name>`, both made on the member against its
 * own serve. A token that exists and that the file there holds is kept; one
 * whose file is missing or holds another (the member was restored from a
 * backup since) is revealed again; only a missing, revoked or expired one is
 * minted. A running worker whose files changed is drained: it read the old
 * ones, and `connect` starts it on the new.
 */
export async function deliverToken(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  const f = files(s.layout);
  await run.verify(true);
  const probe = await run.probe();
  expectInstalled(probe, s);

  const row = await run.token();
  const state = row ? live(row) : "absent";
  // The files there may hold a credential the member does not know (a rotate
  // that stopped short, a restored member): read the current ones and send
  // only what differs.
  const held = probe.token === true || probe.serverToken === true
    ? await run.op("sha", s.layout.root)
    : {};
  if (row && (state === "unused" || state === "enrolled")) {
    if (!sameLabels(row.labels ?? {}, s.labels)) {
      throw new WorkerStepError("token", "labels-changed");
    }
    const sent = await run.deliverFrom(
      "reveal",
      [s.name],
      f.token,
      "revealed",
      String(held.token),
    );
    run.summary.token = sent ? "revealed" : "kept";
  } else if (state === "absent" || state === "revoked" || state === "expired") {
    await run.deliverFrom(
      "create",
      [s.name, s.tokenDuration, ...labelArgs(s.labels)],
      f.token,
      "minted",
    );
    run.summary.token = "minted";
  } else throw new WorkerStepError("token", "state-" + state);

  const servers = await run.serverTokens();
  const newest = servers.at(-1);
  if (newest) {
    const sent = await run.deliverFrom(
      "reveal-server",
      [newest.name],
      f.serverToken,
      "revealed",
      String(held.serverToken),
    );
    run.summary.serverToken = sent ? "revealed" : "kept";
  } else {
    await run.deliverFrom(
      "mint-server",
      [serverTokenName(s), principal(s), s.tokenDuration],
      f.serverToken,
      "minted",
    );
    run.summary.serverToken = "minted";
  }
  if (
    probe.active === "active" &&
    (run.summary.token !== "kept" || run.summary.serverToken !== "kept") &&
    await stop(run) === "stopping"
  ) throw new RecordedFailure(run.record("token", false, "still-draining"));
  return run.record("token");
}

/** A fresh, unique name for a server access token of this worker. */
export const serverTokenName = (s: WorkerSettings) =>
  s.name + "-c" + Date.now().toString(36);

/** The digest of what the unit runs: a change restarts the worker. */
async function runDigest(
  s: WorkerSettings,
  probe: Record<string, z.infer<typeof scalar>>,
) {
  // The CA as it is on the worker: a CA from a vault changes with its value.
  return await sha256(JSON.stringify({
    binary: s.release.binary,
    unit: await sha256(workerUnit(s)),
    ca: String(probe.ca),
  }));
}

async function needsFiles(run: Run, s: WorkerSettings, tokens = true) {
  const probe = await run.probe();
  expectInstalled(probe, s);
  if (
    probe.binary !== s.release.binary ||
    probe.unit !== await sha256(workerUnit(s))
  ) {
    throw new WorkerStepError("probe", "not-installed");
  }
  if (probe.ca === "none") throw new WorkerStepError("probe", "not-installed");
  if (tokens && (probe.token !== true || probe.serverToken !== true)) {
    throw new WorkerStepError("probe", "no-token");
  }
  return probe;
}

/** Check the member binds the token to the machine id the worker keeps. */
async function bound(run: Run) {
  const probe = await run.probe();
  const machine = typeof probe.machineId === "string" &&
      /^[0-9a-f-]{8,64}$/.test(probe.machineId)
    ? probe.machineId
    : null;
  run.machineId = machine;
  const row = await run.token();
  const bindings = (row?.bindings ?? []).map((b) => b.machineId);
  run.summary.tokenState = row ? live(row) : "absent";
  run.summary.tokenExpiresAt = row?.expiresAt ?? null;
  run.summary.bound = machine !== null && bindings.length === 1 &&
    bindings[0] === machine;
  return { probe, row };
}

/**
 * Start the worker's unit (`swamp worker connect`), or restart it when what
 * it runs changed, then wait for the member to list it connected and check
 * that its token is bound to this machine's id. An unchanged, running worker
 * is left alone.
 */
export async function connect(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  await run.verify(true);
  const probe = await needsFiles(run, s);
  const started = await run.op(
    "start",
    s.layout.root,
    s.layout.owner,
    s.layout.unit,
    await runDigest(s, probe),
  );
  run.summary.start = String(started.start);
  const w = await run.connected();
  run.summary.status = w.status;
  await bound(run);
  if (run.summary.bound !== true) {
    throw new RecordedFailure(run.record("connected", false, "not-bound"));
  }
  return run.record("connected");
}

/**
 * Read, change nothing: the unit's state, and on the member the worker's
 * status and labels, its token's state, expiry and binding, and its server
 * tokens. `healthy` says whether all of them are as `connect` left them;
 * `installed` and `tokenFiles` whether the files a restart needs are there.
 */
export async function health(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  await run.verify(true);
  const { probe } = await bound(run);
  const w = await run.worker();
  const servers = await run.serverTokens();
  run.summary.active = String(probe.active);
  // Whether `install` and `deliverToken` left what is there: a file changed
  // or gone since is found here, before a restart needs it.
  run.summary.installed = probe.binary === s.release.binary &&
    probe.unit === await sha256(workerUnit(s)) && probe.ca !== "none" &&
    probe.root === s.layout.owner + ":700" &&
    probe.secrets === s.layout.owner + ":700";
  run.summary.tokenFiles = probe.token === true && probe.serverToken === true;
  run.summary.status = w?.status ?? "absent";
  run.summary.labels = w ? sameLabels(w.labels ?? {}, s.labels) : false;
  run.summary.serverTokens = servers.length;
  run.summary.serverTokenExpiresAt = servers.at(-1)?.expiresAt ?? null;
  run.summary.healthy = probe.active === "active" &&
    (w?.status === "idle" || w?.status === "busy") &&
    run.summary.labels === true && run.summary.tokenState === "enrolled" &&
    run.summary.bound === true && servers.length > 0;
  return run.record("health");
}

/**
 * Stop the worker gracefully: systemd sends it one SIGTERM, on which swamp
 * finishes its in-flight dispatches and disconnects. Wait for the stop
 * within the deadline. The unit stays enabled: `connect` starts it again.
 */
export async function drain(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  await run.verify();
  const stopped = await stop(run);
  if (stopped === "stopping") {
    throw new RecordedFailure(run.record("drained", false, "still-draining"));
  }
  return run.record("drained");
}

async function stop(run: Run) {
  const wait = Math.min(run.s.drainTimeoutSec + 5, run.seconds());
  const r = await run.op("stop", run.l.unit, String(wait));
  run.summary.stop = String(r.stop);
  return r.stop;
}

/**
 * Replace both tokens, whatever state they are in, and end the old ones. The
 * worker is drained first: revoking its enrollment token cuts it off, and
 * swamp's own `worker token rotate` would leave the old one valid until its
 * date. Then the token is revoked and made again under its name, a new server
 * token is minted, and the worker starts on both. Only then are the old
 * server tokens revoked, and the one the worker had is shown to be refused.
 *
 * Stopped anywhere, the worker has at worst no working token: the same call
 * again makes both anew.
 */
export async function rotate(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  const f = files(s.layout);
  await run.verify(true);
  const probe = await needsFiles(run, s, false);
  if (await stop(run) === "stopping") {
    throw new RecordedFailure(run.record("rotated", false, "still-draining"));
  }
  // The server token it has, kept beside the new one to be tried at the end.
  await run.op("hold", s.layout.root, s.layout.owner);
  const row = await run.token();
  const state = row ? live(row) : "absent";
  if (state === "unused" || state === "enrolled") {
    await run.member("revoke", s.name);
  } else if (!["absent", "revoked", "expired"].includes(state)) {
    throw new WorkerStepError("token", "state-" + state);
  }
  await run.deliverFrom(
    "create",
    [s.name, s.tokenDuration, ...labelArgs(s.labels)],
    f.token,
    "rotated",
  );
  run.summary.token = "replaced";
  const name = serverTokenName(s);
  await run.deliverFrom(
    "mint-server",
    [name, principal(s), s.tokenDuration],
    f.serverToken,
    "rotated",
  );
  const started = await run.op(
    "start",
    s.layout.root,
    s.layout.owner,
    s.layout.unit,
    await runDigest(s, probe),
  );
  run.summary.start = String(started.start);
  run.summary.status = (await run.connected()).status;
  await bound(run);
  if (run.summary.bound !== true) {
    throw new RecordedFailure(run.record("rotated", false, "not-bound"));
  }
  const servers = await run.serverTokens();
  const old = servers.filter((t) => t.name !== name);
  for (const t of old) await run.member("revoke-server", t.name);
  run.summary.serverToken = name;
  run.summary.serverTokenExpiresAt =
    servers.find((t) => t.name === name)?.expiresAt ?? null;
  run.summary.revokedServerTokens = old.length;
  await run.refusal();
  return run.record("rotated");
}

/**
 * Take the worker out: drain it, disable and delete its unit and token
 * files, then revoke its enrollment token and its server tokens on the
 * member. The account, binary and cache stay. The member's record of the
 * disconnected worker is left to swamp's own worker GC: `swamp worker
 * prune` acts on the whole pool, not one worker.
 */
export async function remove(input: unknown, rt: WorkerRuntime) {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  const l = s.layout;
  await run.verify(true);
  if (await stop(run) === "stopping") {
    throw new RecordedFailure(run.record("removed", false, "still-draining"));
  }
  await run.op("remove", l.root, l.unitDir, l.unit);
  await revokeTokens(run);
  return run.record("removed");
}

/**
 * For a worker whose machine is gone or cannot be reached: revoke its
 * enrollment token and its server tokens on the member, and touch nothing
 * else. Nothing drains it: a worker that still runs loses its connection, and
 * the step it had with it. `remove` is for a machine that answers.
 */
export async function revoke(input: unknown, rt: WorkerRuntime) {
  const run = new Run(settingsOf(input), rt);
  try {
    await rt.remote.verify(run.m.target);
  } catch {
    throw new WorkerStepError("verify", "member");
  }
  await revokeTokens(run);
  return run.record("revoked");
}

async function revokeTokens(run: Run) {
  const revoked = z.looseObject({
    absent: z.boolean().optional(),
    state: z.string().optional(),
  }).parse(await run.member("revoke", run.s.name));
  run.summary.token = revoked.absent ? "absent" : revoked.state ?? "revoked";
  const servers = await run.serverTokens();
  for (const t of servers) await run.member("revoke-server", t.name);
  run.summary.revokedServerTokens = servers.length;
}

interface WorkerContext {
  globalArgs?: unknown;
  definition: { name: string };
  runModel?: Parameters<typeof sshRemote>[0]["runModel"];
  readModelData: Parameters<typeof sshRemote>[0]["readModelData"];
  queryData?: Parameters<typeof sshRemote>[0]["queryData"];
  vaultService?: { get(vault: string, key: string): Promise<string> };
  writeResource: (
    spec: string,
    name: string,
    data: WorkerRecord,
  ) => Promise<{ name: string }>;
}

/**
 * The real runtime: `@swamp/ssh` through `context.runModel`, and serve's
 * secret delivery and capture with each target's private key read from the
 * vault it names. It runs on the serve or in a local run, not on a remote
 * worker.
 */
export function workerRuntime(context: WorkerContext): WorkerRuntime {
  return {
    remote: sshRemote(context),
    deliver: sshDeliverSecret((target) =>
      vaultValue(context, target.key, "key")
    ),
    async capture(target, argv, timeoutMs) {
      const key = await vaultValue(context, target.key, "key");
      return await capture(
        { argv, target, key },
        AbortSignal.timeout(Math.min(timeoutMs, 900000)),
      );
    },
    secret: (ref) => vaultValue(context, ref, "source-failed"),
  };
}

type Method = (input: unknown, rt: WorkerRuntime) => Promise<WorkerRecord>;

/** `@ehazlett/swamp/worker`: one definition per worker. */
export function workerModel(
  runtime?: (context: WorkerContext) => WorkerRuntime,
) {
  const make = runtime ?? workerRuntime;
  const record = async (context: WorkerContext, run: Method) => {
    let data: WorkerRecord;
    let failure: RecordedFailure | undefined;
    try {
      data = await run(context.globalArgs, make(context));
    } catch (error) {
      if (!(error instanceof RecordedFailure)) throw error;
      failure = error;
      data = error.record;
    }
    // One definition serves the workers of every cluster, and their names
    // repeat: a record is named by its machine.
    const handle = await context.writeResource(
      "worker",
      recordName(data),
      data,
    );
    // The record is written first, so a failure is on record too.
    if (failure) throw failure;
    return { dataHandles: [handle] };
  };
  const method = (description: string, run: Method) => ({
    description,
    // One definition can serve many workers, and its records are a log of
    // what each method did: none of them is the end of the behavior's data.
    // swamp would read a method named `remove` as a delete and mark every
    // record of the definition deleted, the record it just wrote included.
    kind: "action" as const,
    arguments: z.object({}),
    execute: (_: unknown, context: WorkerContext) => record(context, run),
  });
  return {
    type: "@ehazlett/swamp/worker",
    version: "2026.12.23.5",
    globalArguments: workerSettings,
    resources: {
      worker: {
        description:
          "What a method did: steps, file digests, token digests, summary",
        schema: workerRecord,
        lifetime: "infinite",
        garbageCollection: 25,
      },
    },
    methods: {
      install: method(
        "Install or update the pinned swamp, the worker's account, CA and " +
          "unit. Starts nothing",
        install,
      ),
      deliverToken: method(
        "Make the worker's enrollment and server tokens on the member and " +
          "stream them into the worker's token files; existing ones are kept",
        deliverToken,
      ),
      connect: method(
        "Start the worker (or restart it on a change), wait until the member " +
          "lists it, and check its token is bound to its machine id",
        connect,
      ),
      health: method(
        "Read the unit's state and the member's view of the worker and its " +
          "tokens. Changes nothing",
        health,
      ),
      drain: method(
        "One SIGTERM through systemd: the worker finishes in-flight " +
          "dispatches and stops. Waits for the stop",
        drain,
      ),
      rotate: method(
        "Replace both tokens over a drained restart, revoke the old ones " +
          "and show that the serve refuses them",
        rotate,
      ),
      remove: method(
        "Drain, disable and delete the unit and token files, then revoke the " +
          "worker's tokens on the member",
        remove,
      ),
      revoke: method(
        "Revoke the worker's tokens on the member, without its machine: for " +
          "one that is gone or cannot be reached",
        revoke,
      ),
    },
  };
}
export const model = {
  ...workerModel(),
  type: "@ehazlett/swamp/worker",
  version: "2026.12.23.5",
  // Every version so far: the global arguments have not changed, so a
  // definition made by an earlier version (2026.12.20.2 on a
  // live Hub) is upgradable, not stranded.
  upgrades: [
    "2026.12.20.1",
    "2026.12.20.2",
    "2026.12.21.1",
    "2026.12.23.1",
    "2026.12.23.2",
    "2026.12.23.3",
    "2026.12.23.4",
    "2026.12.23.5",
  ].map((toVersion) => ({
    toVersion,
    description: "Global arguments unchanged",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  })),
};
