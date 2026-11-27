/**
 * `@ehazlett/tart/vm` — one Tart VM on the Mac this worker runs on. The
 * behavior's name is the VM's name; its global arguments are the VM's
 * specification.
 *
 * `tart run` blocks for as long as a VM runs, so each VM runs as its own
 * launchd job (`dev.ehazlett.tart.<vm>`) in the worker user's domain, and
 * outlives the method that started it.
 *
 * `stop`, `restart`, `suspend`, and `delete` interrupt or destroy a VM, so they
 * refuse to run without `confirm: true`. Every method reads the VM first and
 * does nothing that is already done.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { unset } from "./_lib/args.ts";
import { liveHost, type TartHost } from "./_lib/host.ts";
import {
  legacyLogPath,
  legacyStateDir,
  logPath,
  stateDir,
} from "./_lib/paths.ts";
import {
  type Domain,
  jobLabel,
  type JobState,
  Launchd,
  legacyJobLabel,
  renderPlist,
  resolveDomain,
} from "./_lib/launchd.ts";
import {
  Env,
  type ExecResult,
  kept,
  runInGuest,
  runSteps,
  Shell,
  type Step,
  type StepResult,
  StepsSchema,
  tail,
  waitForAgent,
  withEnv,
} from "./_lib/guest.ts";
import { setArgs, Tart, type TartSettings, type TartVm } from "./_lib/tart.ts";
import {
  enrollment,
  ensureSwamp,
  ensureUser,
  guestShell,
  type GuestUser,
  guestUser,
  GuestUserName,
  LabelKey,
  LabelValue,
  lockAgentHome,
  lookupUser,
  readLog,
  refuseRemoval,
  removeGuestUser,
  removeService,
  removeWorkerFiles,
  type ScannedWorker,
  scanWorkers,
  serviceRunning,
  type Sh,
  startService,
  stopService,
  SwampVersion,
  targetPaths,
  Token,
  waitForEnrollment,
  WorkerId,
  type WorkerTarget,
  WorkerUrl,
  writePrivate,
  writeService,
} from "./_lib/worker.ts";

/** Schema identifier of a VM record. */
export const VM_SCHEMA = "ehazlett.tart.vm/v1" as const;
/** Schema identifier of one guest command's record. */
export const EXEC_SCHEMA = "ehazlett.tart.exec/v1" as const;
/** Schema identifier of a bootstrap run's record. */
export const BOOTSTRAP_SCHEMA = "ehazlett.tart.bootstrap/v1" as const;
/** Schema identifier of a guest worker's record. */
export const WORKER_SCHEMA = "ehazlett.tart.worker/v1" as const;
/** Schema identifier of the record of every worker in a guest. */
export const WORKERS_SCHEMA = "ehazlett.tart.workers/v1" as const;

const AbsPath = z.string().regex(/^\/[^\0]*$/, "an absolute path");

/** Tart VM names; never starting with `-`, so a name is never read as an option. */
export const VmName = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  "letters, digits, and . _ - only, starting with a letter or digit, at most 63",
);

const VmState = z.enum(["absent", "stopped", "running", "suspended"]);

const Action = z.enum([
  "create",
  "update",
  "start",
  "stop",
  "restart",
  "suspend",
  "sync",
  "ip",
  "delete",
]);

/** A VM as last read or changed. */
export const VmSchema = z.object({
  schema: z.literal(VM_SCHEMA),
  name: z.string(),
  worker: z.string().nullable().describe("swamp worker name of the Mac"),
  hostname: z.string(),
  image: z.string().describe("What the VM is cloned from"),
  state: VmState,
  os: z.enum(["darwin", "linux"]).nullable(),
  cpu: z.number().int().nullable(),
  memoryMb: z.number().int().nullable(),
  diskGb: z.number().int().nullable(),
  display: z.string().nullable(),
  ip: z.string().nullable().describe(
    "The guest's address while it runs and has one",
  ),
  tartHome: z.string().nullable().describe(
    "TART_HOME; null for Tart's default",
  ),
  tartVersion: z.string(),
  autostart: z.boolean(),
  suspendable: z.boolean(),
  supervisor: z.object({
    label: z.string(),
    domain: z.string(),
    plist: z.string().nullable().describe(
      "The job's property list, while one is written",
    ),
    loaded: z.boolean(),
    state: z.string().nullable().describe("launchd's own word for the job"),
    pid: z.number().int().nullable(),
    lastExit: z.string().nullable(),
  }),
  action: Action,
  changed: z.boolean().describe("Whether the method changed anything"),
  at: z.string().datetime(),
});

/** One VM record. */
export type VmRecord = z.infer<typeof VmSchema>;

/** One command run in the guest. */
export const ExecSchema = z.object({
  schema: z.literal(EXEC_SCHEMA),
  vm: z.string(),
  hostname: z.string(),
  command: z.array(z.string()).describe("argv, without its environment"),
  envNames: z.array(z.string()).describe(
    "Names of the variables it was given; values are not recorded",
  ),
  exitCode: z.number().int().nullable().describe("null when it timed out"),
  timedOut: z.boolean().describe(
    "Whether it outlived its timeout; it may still run in the guest",
  ),
  stdout: z.string().describe("The last 16384 characters, after … when cut"),
  stderr: z.string().describe("The last 16384 characters, after … when cut"),
  stdoutTruncated: z.boolean().describe("Whether stdout was cut"),
  stderrTruncated: z.boolean().describe("Whether stderr was cut"),
  durationMs: z.number().int(),
  at: z.string().datetime(),
});

/** One exec record. */
export type ExecRecord = z.infer<typeof ExecSchema>;

const StepStatus = z.enum(["ran", "skipped", "failed", "timedOut", "notRun"]);

/** One bootstrap run. */
export const BootstrapSchema = z.object({
  schema: z.literal(BOOTSTRAP_SCHEMA),
  vm: z.string(),
  hostname: z.string(),
  ok: z.boolean().describe("Every step ran or was skipped"),
  steps: z.array(z.object({
    name: z.string(),
    status: StepStatus,
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int(),
    stdout: z.string().describe("The last 16384 characters, after … when cut"),
    stderr: z.string().describe("The last 16384 characters, after … when cut"),
    stdoutTruncated: z.boolean().describe("Whether stdout was cut"),
    stderrTruncated: z.boolean().describe("Whether stderr was cut"),
  })),
  at: z.string().datetime(),
});

/** One bootstrap record. */
export type BootstrapRecord = z.infer<typeof BootstrapSchema>;

/** The swamp worker inside the VM. */
export const WorkerSchema = z.object({
  schema: z.literal(WORKER_SCHEMA),
  id: z.string().default("").describe(
    "The worker's id in the VM; empty for the VM's original single worker",
  ),
  vm: z.string(),
  hostname: z.string(),
  connected: z.boolean().describe("Whether its service is set up and enrolled"),
  name: z.string().nullable().describe("The worker name it enrolled as"),
  tokenName: z.string().nullable().describe(
    "The enrollment token's name; never its secret",
  ),
  url: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  os: z.enum(["darwin", "linux"]),
  guestUser: z.string().describe("The guest user the worker runs as"),
  service: z.object({
    kind: z.enum(["launchd", "systemd"]),
    name: z.string(),
    path: z.string(),
  }),
  userCreated: z.boolean().default(false).describe(
    "connectWorker: whether this run created the guest user; disconnectWorker: whether it removed it",
  ),
  swampVersion: z.string().nullable(),
  swampInstalled: z.boolean().describe("Whether this run installed swamp"),
  changed: z.boolean(),
  at: z.string().datetime(),
});

/** One guest worker record. */
export type WorkerRecord = z.infer<typeof WorkerSchema>;

/** Every worker service in the guest. */
export const WorkersSchema = z.object({
  schema: z.literal(WORKERS_SCHEMA),
  vm: z.string(),
  hostname: z.string(),
  os: z.enum(["darwin", "linux"]),
  workers: z.array(z.object({
    id: z.string(),
    user: z.string(),
    service: z.object({
      kind: z.enum(["launchd", "systemd"]),
      name: z.string(),
      path: z.string(),
    }),
    url: z.string().nullable(),
    labels: z.record(z.string(), z.string()),
    running: z.boolean().describe("Whether its service is loaded or active"),
    enrolledAs: z.string().nullable().describe(
      "The name its log says it enrolled as since it last started",
    ),
    stopped: z.string().nullable().describe(
      "Why its log says it stopped, if it did",
    ),
  })),
  skipped: z.array(z.string()).describe(
    "Service files that look like workers but name an id or user this extension would not write; left alone",
  ),
  removed: z.boolean().describe("Whether disconnectWorkers removed them"),
  at: z.string().datetime(),
});

/** The record of every worker in a guest. */
export type WorkersRecord = z.infer<typeof WorkersSchema>;

/** The record instance of worker `id`. */
export const workerInstance = (id: string) =>
  id === "" ? "worker" : `worker-${id}`;

/** The VM's specification. */
export const GlobalArgsSchema = z.object({
  image: z.string().min(1).regex(
    /^[^\s-]\S*$/,
    "no spaces, not starting with -",
  )
    .describe(
      "OCI image to clone (pulled if not cached, e.g. ghcr.io/cirruslabs/macos-sequoia-base:latest) or a local VM",
    ),
  worker: unset(z.string()).describe(
    "swamp worker name of the Mac; recorded for workflows to target",
  ),
  cpu: unset(z.number().int().min(1).max(64)).describe(
    "vCPUs; the image's when unset",
  ),
  memoryMb: unset(z.number().int().min(1024)).describe(
    "Memory in MiB; the image's when unset",
  ),
  diskGb: unset(z.number().int().min(10)).describe(
    "Disk size in GB; can only grow; the image's when unset",
  ),
  display: unset(z.string().regex(/^\d{3,5}x\d{3,5}$/, "WIDTHxHEIGHT")),
  autostart: z.boolean().default(false).describe(
    "Start the VM when the worker user logs in (gui domain only)",
  ),
  graphics: z.boolean().default(false).describe(
    "Open a window for the VM; needs a logged-in GUI session",
  ),
  suspendable: z.boolean().default(false).describe(
    "Run with --suspendable so suspend works (takes effect at the next start)",
  ),
  stopTimeoutSeconds: z.number().int().min(1).max(600).default(60).describe(
    "Grace period for the guest to shut down before it is forced off",
  ),
  tartPath: AbsPath.default("/opt/homebrew/bin/tart").describe(
    "The tart binary; launchd jobs have no Homebrew PATH",
  ),
  tartHome: unset(AbsPath).describe(
    "Tart's data directory (TART_HOME), e.g. on an external volume; must exist",
  ),
  launchdDomain: z.string().regex(/^(auto|(gui|user)\/\d+)$/).default("auto")
    .describe(
      "auto: the worker user's GUI session if logged in, else its background domain",
    ),
  commandTimeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  cloneTimeoutMs: z.number().int().min(60_000).max(43_200_000).default(
    10_800_000,
  )
    .describe("Upper bound on a clone, which may pull tens of GB"),
  startTimeoutMs: z.number().int().min(5000).max(900_000).default(120_000)
    .describe("How long a started VM has to report running"),
  agentTimeoutMs: z.number().int().min(5000).max(1_800_000).default(300_000)
    .describe(
      "How long exec and bootstrap wait for the guest agent to answer after boot",
    ),
  ipResolver: z.enum(["dhcp", "arp", "agent"]).default("dhcp").describe(
    "How tart ip finds the guest's address: dhcp for Tart's NAT network, agent for any",
  ),
  bootstrap: StepsSchema.default([]).describe(
    "Steps the bootstrap method runs in the guest, in order",
  ),
});

/** The VM's specification, parsed. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

type Logger = {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
};

type Context = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: Logger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

export { legacyLogPath, legacyStateDir, logPath, stateDir };

/** Where a VM's launchd job's property list goes. */
export function plistPath(
  home: string,
  vm: string,
  autostart: boolean,
): string {
  const file = `${jobLabel(vm)}.plist`;
  // LaunchAgents are loaded at login; the state directory never is.
  return autostart
    ? `${home}/Library/LaunchAgents/${file}`
    : `${stateDir(home)}/launchd/${file}`;
}

/** Where earlier versions put a VM's launchd job's property list. */
export function legacyPlistPath(
  home: string,
  vm: string,
  autostart: boolean,
): string {
  const file = `${legacyJobLabel(vm)}.plist`;
  return autostart
    ? `${home}/Library/LaunchAgents/${file}`
    : `${legacyStateDir(home)}/launchd/${file}`;
}

/** The arguments the VM's job passes to tart. */
export function runArgs(vm: string, g: GlobalArgs): string[] {
  const a = ["run", vm];
  if (!g.graphics) a.push("--no-graphics");
  if (g.suspendable) a.push("--suspendable");
  return a;
}

/** Everything one method run works with. */
type Session = {
  vm: string;
  g: GlobalArgs;
  host: TartHost;
  tart: Tart;
  /** The domain of the VM's job, or where it would be loaded. */
  launchd: Launchd;
  /**
   * The VM's job's label: the new one, or the one an earlier version loaded
   * it under, until `launch` moves it.
   */
  label: string;
  /** Other jobs of this VM's that are loaded (a move cut off half way). */
  others: { launchd: Launchd; label: string }[];
  log: Logger;
  version: string;
  node: string;
};

/** Refuse to touch a machine that cannot run Tart, naming what is missing. */
async function open(ctx: Context, host: TartHost): Promise<Session> {
  const vm = VmName.parse(ctx.definition.name);
  const g = ctx.globalArgs;
  if (host.os !== "darwin" || host.arch !== "aarch64") {
    throw new Error(
      `Tart runs on Apple silicon Macs; this worker is ${host.os}/${host.arch}`,
    );
  }
  if (host.home === "") throw new Error("HOME is not set for the worker user");
  if ((await host.kind(g.tartPath)) !== "file") {
    throw new Error(
      `tart is not installed at ${g.tartPath}; install it (brew install openai/tools/tart) or set tartPath`,
    );
  }
  if (g.tartHome !== undefined && (await host.kind(g.tartHome)) !== "dir") {
    // A missing directory on an external volume usually means it is not
    // mounted; Tart would silently create an empty one in its place.
    throw new Error(
      `TART_HOME ${g.tartHome} does not exist (is its volume mounted?); create it first`,
    );
  }
  const t = g.commandTimeoutMs;
  const tart = new Tart(host.run, {
    path: g.tartPath,
    home: g.tartHome ?? null,
    timeoutMs: t,
  });
  const [version, uid] = await Promise.all([tart.version(), host.uid()]);
  const domain: Domain = await resolveDomain(
    host.run,
    uid,
    g.launchdDomain,
    t,
  );
  // auto picks gui/ while someone is logged in and user/ otherwise, so a job
  // loaded before a login or after a logout is in the other domain; it is
  // followed there rather than left running unseen. A job an earlier version
  // loaded under the old label is followed the same way. The job that runs
  // the VM (it has a pid) wins, then a loaded one under the new label, then
  // any loaded one, then the new label in the resolved domain.
  const domains: Domain[] = g.launchdDomain === "auto" &&
      domain === `gui/${uid}`
    ? [domain, `user/${uid}`]
    : [domain];
  const pairs = domains.flatMap((d) =>
    [jobLabel(vm), legacyJobLabel(vm)].map((label) => ({
      launchd: new Launchd(host.run, d, t),
      label,
    }))
  );
  const states = await Promise.all(
    pairs.map((p) => p.launchd.print(p.label)),
  );
  const loaded = pairs.filter((_, i) => states[i].loaded);
  const pick = pairs.find((_, i) => states[i].pid !== null) ??
    loaded.find((p) => p.label === jobLabel(vm)) ?? loaded[0] ?? pairs[0];
  return {
    vm,
    g,
    host,
    tart,
    launchd: pick.launchd,
    label: pick.label,
    others: loaded.filter((p) => p !== pick),
    log: ctx.logger,
    version,
    node: host.hostname(),
  };
}

/** The VM as Tart sees it now; null when there is no such VM. */
async function read(s: Session): Promise<TartVm | null> {
  if ((await s.tart.find(s.vm)) === null) return null;
  return await s.tart.get(s.vm);
}

/** Whether a job is still trying to run, i.e. not settled down or failed. */
function failed(j: JobState): boolean {
  if (!j.loaded) return true;
  if (j.state === "running" || j.pid !== null) return false;
  return j.lastExit !== null && j.lastExit !== "0" &&
    !/never exited/.test(j.lastExit);
}

/** Poll `done` every `everyMs` until it holds or `ms` pass. */
async function until(
  host: TartHost,
  ms: number,
  everyMs: number,
  done: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = host.now().getTime() + ms;
  for (;;) {
    if (await done()) return true;
    if (host.now().getTime() >= deadline) return false;
    await host.sleep(everyMs);
  }
}

const POLL_MS = 1000;

/**
 * macOS privacy protection keeps launchd jobs off external volumes until the
 * program is allowed in System Settings, and Tart waits silently rather than
 * failing when it is refused.
 */
export const VOLUME_ACCESS_HINT =
  "launchd jobs cannot reach an external volume until macOS allows it: on the Mac, open System Settings → Privacy & Security → Full Disk Access and add tart.app (/opt/homebrew/opt/tart/libexec/tart.app), then start again";

/**
 * The plist paths this VM's job could have been written to, the old names
 * first, so the new ones are found last and win.
 */
function plists(s: Session): string[] {
  return [
    legacyPlistPath(s.host.home, s.vm, true),
    legacyPlistPath(s.host.home, s.vm, false),
    plistPath(s.host.home, s.vm, true),
    plistPath(s.host.home, s.vm, false),
  ];
}

/** Unload every job of this VM's but the current one. */
async function bootoutOthers(s: Session): Promise<void> {
  for (const o of s.others) await o.launchd.bootout(o.label);
  s.others = [];
}

/** Write the VM's job and load it, which starts it. */
async function launch(s: Session): Promise<void> {
  if (s.g.autostart && !s.launchd.domain.startsWith("gui/")) {
    // A LaunchAgent is loaded into the GUI session at login, where it would
    // start a second copy alongside this one.
    throw new Error(
      `autostart needs the gui domain, and ${s.vm} would run in ${s.launchd.domain}; log the worker user in to the Mac's GUI, or set autostart false`,
    );
  }
  const path = plistPath(s.host.home, s.vm, s.g.autostart);
  const log = logPath(s.host.home, s.vm);
  await Promise.all([
    s.host.mkdir(path.slice(0, path.lastIndexOf("/"))),
    s.host.mkdir(log.slice(0, log.lastIndexOf("/"))),
  ]);
  // Rewritten each start, so a changed tartPath, TART_HOME, or flag applies;
  // a job an earlier version loaded under the old label moves to the new one.
  for (const p of plists(s)) if (p !== path) await s.host.remove(p);
  const label = jobLabel(s.vm);
  await bootoutOthers(s);
  if (s.label !== label) {
    await s.launchd.bootout(s.label);
    s.log.info("Moving {vm}'s launchd job from {old} to {label}", {
      vm: s.vm,
      old: s.label,
      label,
    });
    s.label = label;
  }
  await s.host.writeFile(
    path,
    renderPlist({
      label,
      program: s.g.tartPath,
      args: runArgs(s.vm, s.g),
      env: s.tart.env(),
      log,
      runAtLoad: true,
    }),
  );
  // A job left loaded after its VM stopped would ignore the new plist.
  await s.launchd.bootout(s.label);
  await s.launchd.bootstrap(path);
}

/** Unload the VM's jobs and remove their property lists. */
async function unload(s: Session, keepPlist: boolean): Promise<boolean> {
  const before = await s.launchd.print(s.label);
  const others = s.others.length > 0;
  await s.launchd.bootout(s.label);
  await bootoutOthers(s);
  if (!keepPlist || !s.g.autostart) {
    for (const p of plists(s)) await s.host.remove(p);
  } else {
    // An autostart VM keeps its LaunchAgent, so it starts at the next login:
    // the old one until the VM moves, never both, which would start it twice.
    const agent = plistPath(s.host.home, s.vm, true);
    if ((await s.host.kind(agent)) === "file") {
      await s.host.remove(legacyPlistPath(s.host.home, s.vm, true));
    }
  }
  return before.loaded || others;
}

async function record(
  s: Session,
  ctx: Context,
  action: z.infer<typeof Action>,
  vm: TartVm | null,
  changed: boolean,
  ip?: string | null,
): Promise<{ dataHandles: { name: string }[] }> {
  const job = await s.launchd.print(s.label);
  // A quick look, not a wait: a VM that has just started may have no
  // address yet, and the ip method is there to wait for one.
  const addr = ip !== undefined
    ? ip
    : vm?.state === "running"
    ? await s.tart.ip(s.vm, 0, s.g.ipResolver)
    : null;
  let plist: string | null = null;
  for (const p of plists(s)) if ((await s.host.kind(p)) === "file") plist = p;
  const data = VmSchema.parse({
    schema: VM_SCHEMA,
    name: s.vm,
    worker: s.g.worker ?? null,
    hostname: s.node,
    image: s.g.image,
    state: vm?.state ?? "absent",
    os: vm?.os ?? null,
    cpu: vm?.cpu ?? null,
    memoryMb: vm?.memoryMb ?? null,
    diskGb: vm?.diskGb ?? null,
    display: vm?.display ?? null,
    ip: vm?.state === "running" ? addr : null,
    tartHome: s.g.tartHome ?? null,
    tartVersion: s.version,
    autostart: s.g.autostart,
    suspendable: s.g.suspendable,
    supervisor: {
      label: s.label,
      domain: s.launchd.domain,
      plist,
      loaded: job.loaded,
      state: job.state,
      pid: job.pid,
      lastExit: job.lastExit,
    },
    action,
    changed,
    at: s.host.now().toISOString(),
  });
  return { dataHandles: [await ctx.writeResource("vm", "vm", data)] };
}

function settings(g: GlobalArgs): TartSettings {
  return {
    cpu: g.cpu,
    memoryMb: g.memoryMb,
    diskGb: g.diskGb,
    display: g.display,
  };
}

function requireConfirm(action: string, vm: string, confirm: boolean): void {
  if (!confirm) {
    throw new Error(
      `${action} interrupts or destroys VM ${vm}; pass confirm: true to ${action} it`,
    );
  }
}

function missingVm(s: Session): Error {
  return new Error(`VM ${s.vm} does not exist on ${s.node}; run create first`);
}

/** Start a stopped or suspended VM and wait for Tart to report it running. */
async function startVm(s: Session): Promise<TartVm> {
  await launch(s);
  let vm: TartVm | null = null;
  let job: JobState | null = null;
  const up = await until(s.host, s.g.startTimeoutMs, POLL_MS, async () => {
    [vm, job] = await Promise.all([read(s), s.launchd.print(s.label)]);
    return vm?.state === "running" || (job !== null && failed(job));
  });
  if (vm !== null && (vm as TartVm).state === "running") return vm;
  // Unloaded, so launchd stops retrying a job that cannot start.
  await s.launchd.bootout(s.label);
  const tail = (await s.host.tail(logPath(s.host.home, s.vm), 2000)).trim();
  const hung = !up && job !== null && (job as JobState).pid !== null;
  throw new Error(
    `VM ${s.vm} did not start${up ? "" : ` within ${s.g.startTimeoutMs}ms`}${
      hung
        ? " (tart run was still running)"
        : job
        ? ` (tart run last exited ${(job as JobState).lastExit ?? "-"})`
        : ""
    }${tail ? `; tart run said:\n${tail}` : ""}${
      hung && s.g.tartHome?.startsWith("/Volumes/")
        ? `\n${VOLUME_ACCESS_HINT}`
        : ""
    }`,
  );
}

/** What a macOS guest's agent is asked to run to shut it down. */
export const DARWIN_SHUTDOWN = ["sudo", "-n", "/sbin/shutdown", "-h", "now"];

/**
 * Tell a macOS guest to shut down through its agent. Best effort: with no
 * agent or no password-less sudo it does nothing, and the power button and
 * then force follow. On success tart exec usually fails, as the guest goes
 * away under it. Returns whether sudo refused, warning the first time.
 */
async function shutdownByAgent(
  s: Session,
  warned: boolean,
): Promise<boolean> {
  const r = await runInGuest(s.host, s.tart, s.vm, DARWIN_SHUTDOWN, 15_000);
  if (r.exitCode !== 0 && /sudo:|password/i.test(r.stderr)) {
    if (!warned) {
      s.log.warning(
        "VM {vm}'s agent user cannot shut it down without a password; asking through its power button instead",
        { vm: s.vm },
      );
    }
    return true;
  }
  return false;
}

/** How often a guest that has not gone down is asked again. */
const ASK_AGAIN_MS = 5000;

/** Signal `tart run` takes as "ask the guest to shut down". */
export const GRACEFUL_STOP_SIGNAL = "SIGUSR2";

/**
 * Shut a running VM down and wait for Tart to report it stopped.
 *
 * `tart stop` stops the VM at once, as pulling the plug would, so the guest
 * is first asked to shut itself down: `tart run` passes SIGUSR2 on to it as a
 * press of its power button. Linux guests shut down on that; macOS asks the
 * logged-in user what to do, so a macOS guest is also told to shut down
 * through its agent. Only a guest that is still up after stopTimeoutSeconds
 * is forced off.
 */
async function stopVm(s: Session): Promise<TartVm> {
  let vm: TartVm | null = await read(s);
  const down = () => async () => {
    vm = await read(s);
    return vm === null || vm.state !== "running";
  };
  const job = await s.launchd.print(s.label);
  const supervised = job.loaded && job.pid !== null;
  const darwin = vm?.os === "darwin";
  if (!supervised) {
    s.log.warning(
      "VM {vm} is not running under its launchd job {label}, so its power button cannot be pressed",
      { vm: s.vm, label: s.label },
    );
  }
  // A guest still booting misses a request, so it is asked again until it
  // goes down.
  let warned = false;
  const ask = async () => {
    if (darwin) warned = await shutdownByAgent(s, warned) || warned;
    if (supervised) await s.launchd.kill(GRACEFUL_STOP_SIGNAL, s.label);
  };
  let off = false;
  if (supervised || darwin) {
    let next = 0;
    off = await until(
      s.host,
      s.g.stopTimeoutSeconds * 1000,
      POLL_MS,
      async () => {
        if (await down()()) return true;
        if (s.host.now().getTime() >= next) {
          await ask();
          next = s.host.now().getTime() + ASK_AGAIN_MS;
        }
        return false;
      },
    );
  }
  if (!off && (supervised || darwin)) {
    s.log.warning(
      "VM {vm} did not shut down within {timeout}s; forcing it off",
      { vm: s.vm, timeout: s.g.stopTimeoutSeconds },
    );
  } else if (!off) {
    s.log.warning(
      "VM {vm} cannot be asked to shut down; forcing it off",
      { vm: s.vm },
    );
  }
  if (!off && (await read(s))?.state === "running") {
    await s.tart.stop(s.vm, 5);
    await until(s.host, 30_000, POLL_MS, down());
  }
  await unload(s, true);
  // Unloading ends tart run, and a VM it kept up goes down with it.
  const now = await read(s);
  if (now === null) throw new Error(`VM ${s.vm} disappeared while stopping`);
  if (now.state === "running") {
    throw new Error(`VM ${s.vm} is still running after tart stop`);
  }
  return now;
}

type Seam = { _host?: TartHost };

/** Read the VM and refuse unless it is running. */
async function running(s: Session): Promise<TartVm> {
  const vm = await read(s);
  if (vm === null) throw missingVm(s);
  if (vm.state !== "running") {
    throw new Error(`VM ${s.vm} is ${vm.state}; start it first`);
  }
  return vm;
}
const Confirm = z.object({
  confirm: z.boolean().default(false).describe(
    "Must be true: this interrupts or destroys the VM",
  ),
});
type ConfirmT = z.infer<typeof Confirm> & Seam;

/** Where create builds a VM before it takes its name; never a valid VmName. */
export function stagingName(vm: string): string {
  return `_creating.${vm}`;
}

async function create(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  let changed = false;
  if (vm === null) {
    s.log.info("Cloning {image} to {vm} on {node}", {
      image: s.g.image,
      vm: s.vm,
      node: s.node,
    });
    // Built under a name no VM can have and renamed when done, so a create
    // that fails or is interrupted never leaves a half-set-up VM behind
    // under the real name, where a re-run would take it as finished.
    const temp = stagingName(s.vm);
    if ((await s.tart.find(temp)) !== null) await s.tart.delete(temp);
    await s.tart.clone(s.g.image, temp, s.g.cloneTimeoutMs);
    try {
      await s.tart.set(temp, setArgs(await s.tart.get(temp), settings(s.g)));
      await s.tart.rename(temp, s.vm);
    } catch (e) {
      await s.tart.delete(temp).catch(() => {});
      throw e;
    }
    vm = await s.tart.get(s.vm);
    changed = true;
  } else {
    const drift = setArgs(vm, settings(s.g));
    if (drift.length > 0) {
      s.log.warning(
        "VM {vm} exists and differs from its arguments ({drift}); create leaves it as is",
        {
          vm: s.vm,
          drift: drift.join(" "),
        },
      );
    } else {
      s.log.info("VM {vm} already exists on {node}; nothing to do", {
        vm: s.vm,
        node: s.node,
      });
    }
  }
  return await record(s, ctx, "create", vm, changed);
}

async function update(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  const args = setArgs(vm, settings(s.g));
  if (args.length === 0) {
    s.log.info("VM {vm} already matches its arguments; nothing to do", {
      vm: s.vm,
    });
    return await record(s, ctx, "update", vm, false);
  }
  if (s.g.diskGb !== undefined && s.g.diskGb < vm.diskGb) {
    throw new Error(
      `VM ${s.vm}'s disk is ${vm.diskGb} GB; a disk can only grow, not shrink to ${s.g.diskGb} GB`,
    );
  }
  if (vm.state !== "stopped") {
    throw new Error(
      `VM ${s.vm} is ${vm.state}; stop it first to apply ${args.join(" ")}`,
    );
  }
  s.log.info("Updating {vm}: {args}", { vm: s.vm, args: args.join(" ") });
  await s.tart.set(s.vm, args);
  vm = await s.tart.get(s.vm);
  return await record(s, ctx, "update", vm, true);
}

async function ip(ctx: Context, host: TartHost, waitSeconds: number) {
  const s = await open(ctx, host);
  const vm = await running(s);
  const addr = await s.tart.ip(s.vm, waitSeconds, s.g.ipResolver);
  if (addr === null) {
    throw new Error(
      `VM ${s.vm} has no IP address after ${waitSeconds}s (resolver ${s.g.ipResolver}); a guest on a bridged network needs ipResolver arp or agent`,
    );
  }
  s.log.info("VM {vm} is at {ip}", { vm: s.vm, ip: addr });
  return await record(s, ctx, "ip", vm, false, addr);
}

const ExecArgs = z.object({
  command: z.array(z.string()).min(1).optional().describe(
    "argv to run, without a shell; give this or script",
  ),
  script: z.string().min(1).optional().describe(
    "Script to run with `shell -c`; give this or command",
  ),
  env: Env.describe(
    "Environment for the command; names are recorded, values are not, but they show in process lists: no secrets",
  ),
  shell: Shell.describe("The shell a script runs with"),
  timeoutSeconds: z.number().int().min(1).max(86_400).default(600),
  allowFailure: z.boolean().default(false).describe(
    "Record a non-zero exit instead of failing the method",
  ),
});
type ExecArgsT = z.infer<typeof ExecArgs> & Seam;

async function exec(ctx: Context, host: TartHost, a: ExecArgsT) {
  if ((a.command === undefined) === (a.script === undefined)) {
    throw new Error("exec takes exactly one of command or script");
  }
  const argv = a.command ?? [a.shell, "-c", a.script!];
  const s = await open(ctx, host);
  await running(s);
  await waitForAgent(s.host, s.tart, s.vm, s.g.agentTimeoutMs);
  s.log.info("Running in {vm}: {command}", {
    vm: s.vm,
    command: argv.join(" "),
  });
  const r: ExecResult = await runInGuest(
    s.host,
    s.tart,
    s.vm,
    withEnv(argv, a.env),
    a.timeoutSeconds * 1000,
  );
  const data = ExecSchema.parse({
    schema: EXEC_SCHEMA,
    vm: s.vm,
    hostname: s.node,
    command: argv,
    envNames: Object.keys(a.env).sort(),
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    ...kept(r),
    durationMs: r.durationMs,
    at: s.host.now().toISOString(),
  });
  const handle = await ctx.writeResource("exec", "exec", data);
  if (r.timedOut) {
    throw new Error(
      `${
        argv.join(" ")
      } did not finish in ${a.timeoutSeconds}s; it may still be running in VM ${s.vm}`,
    );
  }
  if (r.exitCode !== 0 && !a.allowFailure) {
    throw new Error(
      `${argv.join(" ")} exited ${r.exitCode} in VM ${s.vm}${
        r.exitCode === 125 ? " (125: tart exec could not start it)" : ""
      }: ${tail(r.stderr.trim() || r.stdout.trim(), 2000)}`,
    );
  }
  return { dataHandles: [handle] };
}

const BootstrapArgs = z.object({
  steps: StepsSchema.optional().describe(
    "Steps to run instead of the behavior's bootstrap argument",
  ),
});
type BootstrapArgsT = z.infer<typeof BootstrapArgs> & Seam;

async function bootstrap(ctx: Context, host: TartHost, a: BootstrapArgsT) {
  const steps: Step[] = a.steps ?? ctx.globalArgs.bootstrap;
  const s = await open(ctx, host);
  await running(s);
  let results: StepResult[] = [];
  if (steps.length === 0) {
    s.log.info("VM {vm} has no bootstrap steps; nothing to do", { vm: s.vm });
  } else {
    await waitForAgent(s.host, s.tart, s.vm, s.g.agentTimeoutMs);
    results = await runSteps(s.host, s.tart, s.vm, steps, (st, r) => {
      const level = r.status === "ran" || r.status === "skipped"
        ? "info"
        : "warning";
      s.log[level]("Step {step}: {status} ({ms}ms)", {
        step: st.name,
        status: r.status,
        ms: r.durationMs,
      });
    });
  }
  const bad = results.find((r) =>
    r.status === "failed" || r.status === "timedOut"
  );
  const data = BootstrapSchema.parse({
    schema: BOOTSTRAP_SCHEMA,
    vm: s.vm,
    hostname: s.node,
    ok: bad === undefined,
    steps: results,
    at: s.host.now().toISOString(),
  });
  const handle = await ctx.writeResource("bootstrap", "bootstrap", data);
  if (bad !== undefined) {
    throw new Error(
      bad.status === "timedOut"
        ? `bootstrap step "${bad.name}" did not finish in time; it may still be running in VM ${s.vm}`
        : `bootstrap step "${bad.name}" exited ${bad.exitCode} in VM ${s.vm}: ${
          tail(bad.stderr.trim() || bad.stdout.trim(), 2000)
        }`,
    );
  }
  return { dataHandles: [handle] };
}

/** The labels a guest worker always carries, under any given ones. */
export function guestLabels(
  vm: string,
  os: "darwin" | "linux",
  macWorker: string | undefined,
  extra: Record<string, string>,
  id = "",
): Record<string, string> {
  return {
    tart: "guest",
    os: os === "darwin" ? "macos" : "linux",
    ...(macWorker ? { "tart-host": macWorker } : {}),
    "tart-vm": vm,
    ...(id ? { "tart-worker": id } : {}),
    ...extra,
  };
}

const IdArg = WorkerId.default("").describe(
  "The worker's id in the VM, such as a project's name; empty for the VM's single original worker",
);

const ConnectWorkerArgs = z.object({
  id: IdArg,
  user: z.union([z.literal(""), GuestUserName]).default("").describe(
    "Guest user to run this worker as, created if missing (needs an id); empty = the Tart Guest Agent's user",
  ),
  allowAgentUser: z.boolean().default(false).describe(
    "Allow user to name the agent's own user, whose jobs are not isolated from anything",
  ),
  url: WorkerUrl.describe(
    "Where the worker connects: the serve's worker address, or a proxy's in front of it",
  ),
  token: Token.meta({ sensitive: true }).describe(
    "Enrollment token; the worker is named after it",
  ),
  serverToken: Token.optional().meta({ sensitive: true }).describe(
    "Server access token, when the serve or its proxy asks for one",
  ),
  labels: z.record(LabelKey, LabelValue).default({}).describe(
    "Labels on top of tart=guest, os, tart-host, tart-vm, and tart-worker",
  ),
  swampVersion: SwampVersion.default("stable").describe(
    "swamp release to install; stable keeps whatever is installed",
  ),
  installTimeoutSeconds: z.number().int().min(30).max(3600).default(900),
  enrollTimeoutSeconds: z.number().int().min(5).max(600).default(90),
}).superRefine((a, c) => {
  if (a.user !== "" && a.id === "") {
    c.addIssue({
      code: "custom",
      message:
        "user needs an id, so the VM's original worker never changes users",
      path: ["user"],
    });
  }
});
type ConnectWorkerArgsT = z.infer<typeof ConnectWorkerArgs> & Seam;

const DisconnectWorkerArgs = z.object({
  confirm: z.boolean().default(false).describe(
    "Must be true: this stops the worker",
  ),
  id: IdArg,
  removeUser: z.boolean().default(false).describe(
    "Also delete the worker's guest user and its home; only a user connectWorker created",
  ),
  user: z.union([z.literal(""), GuestUserName]).default("").describe(
    "The guest user to remove when the worker's service is already gone",
  ),
});
type DisconnectWorkerArgsT = z.infer<typeof DisconnectWorkerArgs> & Seam;

/** Where a worker's service is defined. */
function serviceOf(os: "darwin" | "linux", t: WorkerTarget) {
  const p = targetPaths(t);
  return os === "darwin"
    ? { kind: "launchd" as const, name: p.label, path: p.plist }
    : { kind: "systemd" as const, name: p.unitName, path: p.unit };
}

/** A running VM's guest, reached through its agent. */
type Guest = {
  s: Session;
  os: "darwin" | "linux";
  sh: Sh;
  agent: GuestUser;
  /** A shell as `user`, in its home: the agent's own, or through sudo. */
  as: (user: GuestUser) => Sh;
};

async function guestOf(
  ctx: Context,
  host: TartHost,
  agentTimeoutMs?: number,
): Promise<Guest> {
  const s = await open(ctx, host);
  const vm = await running(s);
  await waitForAgent(
    s.host,
    s.tart,
    s.vm,
    agentTimeoutMs ?? s.g.agentTimeoutMs,
  );
  const sh = guestShell(s.tart, s.vm);
  const agent = await guestUser(sh);
  return {
    s,
    os: vm.os,
    sh,
    agent,
    as: (user) =>
      user.user === agent.user ? sh : guestShell(s.tart, s.vm, user),
  };
}

/** The target of a scanned worker; its user's uid is -1 when the user is gone. */
async function targetOf(g: Guest, w: ScannedWorker): Promise<WorkerTarget> {
  if (w.user === g.agent.user) {
    return { id: w.id, user: g.agent, daemon: w.daemon, legacy: w.legacy };
  }
  const l = await lookupUser(g.sh, g.os, w.user);
  return {
    id: w.id,
    user: l.exists
      ? { home: l.home, uid: l.uid, user: w.user }
      : { home: "/nonexistent", uid: -1, user: w.user },
    daemon: w.daemon,
    legacy: w.legacy,
  };
}

/** Remove one scanned worker's service and files; whether anything was there. */
async function takeDown(g: Guest, t: WorkerTarget): Promise<boolean> {
  let changed = await removeService(g.sh, g.os, t);
  if (t.user.uid >= 0) {
    changed = await removeWorkerFiles(g.as(t.user), t) || changed;
  }
  return changed;
}

/** A disconnected worker's record. */
function downRecord(
  g: Guest,
  t: WorkerTarget,
  changed: boolean,
  userRemoved: boolean,
): WorkerRecord {
  return WorkerSchema.parse({
    schema: WORKER_SCHEMA,
    id: t.id,
    vm: g.s.vm,
    hostname: g.s.node,
    connected: false,
    name: null,
    tokenName: null,
    url: null,
    labels: {},
    os: g.os,
    guestUser: t.user.user,
    service: serviceOf(g.os, t),
    userCreated: userRemoved,
    swampVersion: null,
    swampInstalled: false,
    changed,
    at: g.s.host.now().toISOString(),
  });
}

async function connectWorker(
  ctx: Context,
  host: TartHost,
  a: ConnectWorkerArgsT,
) {
  const g = await guestOf(ctx, host);
  const { s, os } = g;
  if (a.user === g.agent.user && !a.allowAgentUser) {
    throw new Error(
      `user ${a.user} is the Tart Guest Agent's own user, an admin whose jobs are isolated from nothing; pick another user, leave user empty, or pass allowAgentUser: true`,
    );
  }
  let user = g.agent;
  let created = false;
  if (a.user !== "" && a.user !== g.agent.user) {
    let marked: boolean;
    ({ user, created, marked } = await ensureUser(g.sh, os, a.user));
    if (!marked) {
      s.log.warning(
        "Guest user {user} in {vm} existed already and was not created by this extension: its groups (admin?) and the modes of its home are left as they are, so it is only as isolated as they make it",
        { user: a.user, vm: s.vm },
      );
    }
    if (await lockAgentHome(g.sh)) {
      s.log.info("Closed {agent}'s home in {vm} to other users", {
        agent: g.agent.user,
        vm: s.vm,
      });
    }
    if (created) {
      s.log.info("Created guest user {user} in {vm}", {
        user: a.user,
        vm: s.vm,
      });
    }
  }
  const t: WorkerTarget = {
    id: a.id,
    user,
    daemon: os === "darwin" && user.user !== g.agent.user,
  };
  const ush = g.as(user);
  let changed = created;
  // The same id under another user, or run another way, moves: its old
  // service and files go first. Under an earlier version's label, the same
  // user's service moves to the new label and keeps its token and cache,
  // whose paths are the same. No other id is touched.
  const { workers } = await scanWorkers(g.sh, os, g.agent);
  for (const w of workers.filter((w) => w.id === a.id)) {
    if (w.user !== user.user || w.daemon !== t.daemon) {
      await takeDown(g, await targetOf(g, w));
      s.log.info("Moved worker {id} in {vm} from user {from} to {to}", {
        id: a.id || "(default)",
        vm: s.vm,
        from: w.user,
        to: user.user,
      });
    } else if (w.legacy) {
      await removeService(g.sh, os, await targetOf(g, w));
      s.log.info("Moving worker {id} in {vm} from {old} to its new label", {
        id: a.id || "(default)",
        vm: s.vm,
        old: w.service.name,
      });
    } else continue;
    changed = true;
  }
  const p = targetPaths(t);
  const sw = await ensureSwamp(
    ush,
    p.bin,
    a.swampVersion,
    a.installTimeoutSeconds * 1000,
  );
  if (sw.installed) {
    s.log.info("Installed swamp {version} in {vm} for {user}", {
      version: sw.version,
      vm: s.vm,
      user: user.user,
    });
  }
  const labels = guestLabels(s.vm, os, s.g.worker, a.labels, a.id);
  const spec = { url: a.url, labels, serverToken: a.serverToken !== undefined };
  changed = sw.installed || changed;
  changed = await writePrivate(ush, p.token, a.token) || changed;
  if (a.serverToken !== undefined) {
    changed = await writePrivate(ush, p.serverToken, a.serverToken) ||
      changed;
  }
  changed = await writeService(g.sh, os, t, spec) || changed;
  await startService(g.sh, ush, os, t, changed);
  let name: string;
  try {
    name = await waitForEnrollment(
      s.host,
      ush,
      p.log,
      a.enrollTimeoutSeconds * 1000,
    );
  } catch (e) {
    // A refused token stays refused: stop the service rather than leave it
    // retrying. connectWorker with a good token starts it again.
    await stopService(g.sh, os, t);
    throw e;
  }
  s.log.info("The swamp worker {id} in {vm} is enrolled as {name}", {
    id: a.id || "(default)",
    vm: s.vm,
    name,
  });
  const data = WorkerSchema.parse({
    schema: WORKER_SCHEMA,
    id: a.id,
    vm: s.vm,
    hostname: s.node,
    connected: true,
    name,
    tokenName: a.token.slice(0, a.token.indexOf(".")),
    url: a.url,
    labels,
    os,
    guestUser: user.user,
    service: serviceOf(os, t),
    userCreated: created,
    swampVersion: sw.version,
    swampInstalled: sw.installed,
    changed,
    at: s.host.now().toISOString(),
  });
  return {
    dataHandles: [
      await ctx.writeResource("worker", workerInstance(a.id), data),
    ],
  };
}

async function disconnectWorker(
  ctx: Context,
  host: TartHost,
  a: DisconnectWorkerArgsT,
) {
  const g = await guestOf(ctx, host);
  const { s, os } = g;
  const { workers } = await scanWorkers(g.sh, os, g.agent);
  // An id's old-label service sorts first, so `w` is its newest; any other
  // (a move cut off half way) goes too.
  const mine = workers.filter((x) => x.id === a.id);
  const w = mine.at(-1);
  if (w && a.user !== "" && a.user !== w.user) {
    throw new Error(
      `worker ${
        a.id || "(default)"
      } in ${s.vm} runs as ${w.user}, not ${a.user}`,
    );
  }
  const userName = w?.user ?? (a.user || g.agent.user);
  // Everything removeUser would refuse is refused before anything changes.
  if (a.removeUser) {
    if (!w && a.user === "") {
      throw new Error(
        `VM ${s.vm} has no worker ${
          a.id || "(default)"
        }, so its user is unknown; pass user to remove one`,
      );
    }
    if (userName === g.agent.user) {
      throw new Error(
        `worker ${
          a.id || "(default)"
        } runs as the agent's own user ${userName}, which is never removed`,
      );
    }
    const others = workers.filter((x) => x.id !== a.id && x.user === userName);
    if (others.length > 0) {
      throw new Error(
        `guest user ${userName} also runs worker(s) ${
          others.map((x) => x.id || "(default)").join(", ")
        }; disconnect them first`,
      );
    }
    refuseRemoval(os, userName, await lookupUser(g.sh, os, userName));
  }
  // With no service left, the named user's leftover files still go.
  const t = await targetOf(
    g,
    w ?? {
      id: a.id,
      user: userName,
      daemon: os === "darwin" && userName !== g.agent.user,
      legacy: false,
      service: { kind: "launchd", name: "", path: "" },
      url: null,
      labels: {},
    },
  );
  let changed = false;
  for (const o of mine.slice(0, -1)) {
    changed = await takeDown(g, await targetOf(g, o)) || changed;
  }
  changed = await takeDown(g, t) || changed;
  let userRemoved = false;
  if (a.removeUser) {
    const removed = await removeGuestUser(g.sh, os, userName);
    // Only a leftover group is a change, but no user was removed.
    userRemoved = removed === "user";
    changed = removed !== null || changed;
  }
  s.log.info(
    changed
      ? "Removed the swamp worker {id} from {vm}; revoke its token on the serve so it cannot enroll again"
      : "VM {vm} has no swamp worker {id}; nothing to do",
    { vm: s.vm, id: a.id || "(default)" },
  );
  if (userRemoved) {
    s.log.info("Removed guest user {user} and its home from {vm}", {
      user: userName,
      vm: s.vm,
    });
  }
  return {
    dataHandles: [
      await ctx.writeResource(
        "worker",
        workerInstance(a.id),
        downRecord(g, t, changed, userRemoved),
      ),
    ],
  };
}

/** Every scanned worker, with whether it runs and what its log says. */
async function inspect(g: Guest, workers: ScannedWorker[]) {
  const out: WorkersRecord["workers"] = [];
  for (const w of workers) {
    const t = await targetOf(g, w);
    const running = await serviceRunning(g.sh, g.os, t);
    const e = t.user.uid < 0
      ? { name: null, stopped: `guest user ${w.user} does not exist` }
      : enrollment(await readLog(g.as(t.user), targetPaths(t).log));
    out.push({
      id: w.id,
      user: w.user,
      service: w.service,
      url: w.url,
      labels: w.labels,
      running,
      enrolledAs: running ? e.name : null,
      stopped: e.stopped,
    });
  }
  return out;
}

function workersRecord(
  g: Guest,
  workers: WorkersRecord["workers"],
  skipped: string[],
  removed: boolean,
): WorkersRecord {
  return WorkersSchema.parse({
    schema: WORKERS_SCHEMA,
    vm: g.s.vm,
    hostname: g.s.node,
    os: g.os,
    workers,
    skipped,
    removed,
    at: g.s.host.now().toISOString(),
  });
}

async function listWorkers(ctx: Context, host: TartHost) {
  const g = await guestOf(ctx, host);
  const { workers, skipped } = await scanWorkers(g.sh, g.os, g.agent);
  for (const p of skipped) {
    g.s.log.warning("Left alone {path}: not a worker this extension writes", {
      path: p,
    });
  }
  const rec = workersRecord(g, await inspect(g, workers), skipped, false);
  g.s.log.info("VM {vm} has {n} swamp worker(s)", {
    vm: g.s.vm,
    n: rec.workers.length,
  });
  return { dataHandles: [await ctx.writeResource("workers", "workers", rec)] };
}

/** How long disconnectWorkers waits for the agent: a VM with none is deleted anyway. */
const QUICK_AGENT_MS = 30_000;

async function disconnectWorkers(ctx: Context, host: TartHost) {
  const g = await guestOf(ctx, host, QUICK_AGENT_MS);
  const { workers, skipped } = await scanWorkers(g.sh, g.os, g.agent);
  const listed = await inspect(g, workers);
  const handles = [];
  for (const w of workers) {
    const t = await targetOf(g, w);
    const changed = await takeDown(g, t);
    handles.push(
      await ctx.writeResource(
        "worker",
        workerInstance(w.id),
        downRecord(g, t, changed, false),
      ),
    );
  }
  g.s.log.info(
    workers.length > 0
      ? "Removed {n} swamp worker(s) from {vm}; revoke their tokens on the serve"
      : "VM {vm} has no swamp workers; nothing to do",
    { vm: g.s.vm, n: workers.length },
  );
  handles.push(
    await ctx.writeResource(
      "workers",
      "workers",
      workersRecord(g, listed, skipped, workers.length > 0),
    ),
  );
  return { dataHandles: handles };
}

async function start(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  if (vm.state === "running") {
    const job = await s.launchd.print(s.label);
    if (job.pid !== null || job.state === "running") {
      s.log.info("VM {vm} is already running; nothing to do", { vm: s.vm });
    } else {
      s.log.warning(
        "VM {vm} is running, but not under its launchd job {label}; leaving it as is",
        { vm: s.vm, label: s.label },
      );
    }
    return await record(s, ctx, "start", vm, false);
  }
  s.log.info("Starting {vm} ({state}) under {domain}/{label}", {
    vm: s.vm,
    state: vm.state,
    domain: s.launchd.domain,
    label: s.label,
  });
  vm = await startVm(s);
  return await record(s, ctx, "start", vm, true);
}

async function stop(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  let changed: boolean;
  if (vm.state === "running") {
    s.log.info("Stopping {vm} (up to {timeout}s to shut down)", {
      vm: s.vm,
      timeout: s.g.stopTimeoutSeconds,
    });
    vm = await stopVm(s);
    changed = true;
  } else {
    // Nothing runs; a job left loaded is cleaned up.
    changed = await unload(s, true);
    s.log.info("VM {vm} is already {state}; nothing to do", {
      vm: s.vm,
      state: vm.state,
    });
  }
  return await record(s, ctx, "stop", vm, changed);
}

async function restart(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  if (vm.state === "running") await stopVm(s);
  vm = await startVm(s);
  return await record(s, ctx, "restart", vm, true);
}

async function suspend(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  if (vm.state === "suspended") {
    s.log.info("VM {vm} is already suspended; nothing to do", { vm: s.vm });
    return await record(s, ctx, "suspend", vm, false);
  }
  if (vm.state !== "running") {
    throw new Error(
      `VM ${s.vm} is ${vm.state}; only a running VM can be suspended`,
    );
  }
  if (!s.g.suspendable) {
    throw new Error(
      `VM ${s.vm} was not started suspendable; set suspendable: true and restart it first`,
    );
  }
  await s.tart.suspend(s.vm);
  await until(s.host, 60_000, POLL_MS, async () => {
    vm = await read(s);
    return vm === null || vm.state !== "running";
  });
  await unload(s, true);
  if (vm === null) throw new Error(`VM ${s.vm} disappeared while suspending`);
  return await record(s, ctx, "suspend", vm, true);
}

async function sync(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  return await record(s, ctx, "sync", await read(s), false);
}

async function remove(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  const vm = await read(s);
  // Shut down gently first: unloading the job would kill tart run, and the
  // guest with it.
  if (vm?.state === "running") {
    s.log.info("Stopping {vm} before deleting it", { vm: s.vm });
    await stopVm(s);
  }
  let changed = await unload(s, false);
  await s.host.remove(logPath(s.host.home, s.vm));
  await s.host.remove(legacyLogPath(s.host.home, s.vm));
  if (vm !== null) {
    await s.tart.delete(s.vm);
    s.log.info("Deleted VM {vm} from {node}", { vm: s.vm, node: s.node });
    changed = true;
  } else {
    s.log.info("VM {vm} does not exist on {node}; nothing to delete", {
      vm: s.vm,
      node: s.node,
    });
  }
  return await record(s, ctx, "delete", null, changed);
}

const none = z.object({});

/** The `@ehazlett/tart/vm` behavior. */
export const model = {
  type: "@ehazlett/tart/vm",
  version: "2026.11.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    vm: {
      description:
        "The VM's state and launchd job after the last method (ehazlett.tart.vm/v1)",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    exec: {
      description:
        "The last command run in the guest: its exit code and output (ehazlett.tart.exec/v1)",
      schema: ExecSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    bootstrap: {
      description:
        "The last bootstrap run: what became of each step (ehazlett.tart.bootstrap/v1)",
      schema: BootstrapSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    worker: {
      description:
        "One swamp worker in the guest, by id (instance worker, or worker-<id>): its name, user, labels, and service (ehazlett.tart.worker/v1)",
      schema: WorkerSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    workers: {
      description:
        "Every swamp worker service in the guest: id, user, url, labels, running, enrolled (ehazlett.tart.workers/v1)",
      schema: WorkersSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    create: {
      description:
        "Clone the VM from its image (pulling it if needed) and apply cpu, memory, disk, and display; does not start it. Does nothing if it exists",
      arguments: none,
      execute: (a: Seam, ctx: Context) => create(ctx, a._host ?? liveHost()),
    },
    update: {
      description:
        "Apply changed cpu, memory, disk, and display to the stopped VM; a disk can only grow",
      arguments: none,
      execute: (a: Seam, ctx: Context) => update(ctx, a._host ?? liveHost()),
    },
    start: {
      description: "Start the VM under its launchd job and wait until it runs",
      arguments: none,
      execute: (a: Seam, ctx: Context) => start(ctx, a._host ?? liveHost()),
    },
    stop: {
      description:
        "Shut the VM down, forcing it off after stopTimeoutSeconds (requires confirm: true)",
      arguments: Confirm,
      execute: async (a: ConfirmT, ctx: Context) => {
        requireConfirm("stop", ctx.definition.name, a.confirm);
        return await stop(ctx, a._host ?? liveHost());
      },
    },
    restart: {
      description:
        "Stop the VM if it runs, then start it; applies changed arguments (requires confirm: true)",
      arguments: Confirm,
      execute: async (a: ConfirmT, ctx: Context) => {
        requireConfirm("restart", ctx.definition.name, a.confirm);
        return await restart(ctx, a._host ?? liveHost());
      },
    },
    suspend: {
      description:
        "Save the running VM's memory to disk and stop it; start resumes it (requires confirm: true)",
      arguments: Confirm,
      execute: async (a: ConfirmT, ctx: Context) => {
        requireConfirm("suspend", ctx.definition.name, a.confirm);
        return await suspend(ctx, a._host ?? liveHost());
      },
    },
    ip: {
      description:
        "Wait for the running VM's IP address and record it with the VM",
      arguments: z.object({
        waitSeconds: z.number().int().min(0).max(900).default(120),
      }),
      execute: (a: { waitSeconds: number } & Seam, ctx: Context) =>
        ip(ctx, a._host ?? liveHost(), a.waitSeconds),
    },
    exec: {
      description:
        "Run one command or script in the running VM through the Tart Guest Agent and record its exit code and output",
      arguments: ExecArgs,
      execute: (a: ExecArgsT, ctx: Context) =>
        exec(ctx, a._host ?? liveHost(), a),
    },
    bootstrap: {
      description:
        "Run the bootstrap steps in the running VM in order, skipping those whose unless check passes, stopping at the first failure",
      arguments: BootstrapArgs,
      execute: (a: BootstrapArgsT, ctx: Context) =>
        bootstrap(ctx, a._host ?? liveHost(), a),
    },
    connectWorker: {
      description:
        "Install swamp in the running VM and run a swamp worker there as a service, enrolled with the given token; with id and user, one of several, as its own guest user",
      arguments: ConnectWorkerArgs,
      execute: (a: ConnectWorkerArgsT, ctx: Context) =>
        connectWorker(ctx, a._host ?? liveHost(), a),
    },
    disconnectWorker: {
      description:
        "Stop one of the VM's swamp workers, by id, and remove its service and tokens, and with removeUser its guest user (requires confirm: true); revoke its token on the serve",
      arguments: DisconnectWorkerArgs,
      execute: async (a: DisconnectWorkerArgsT, ctx: Context) => {
        requireConfirm("disconnectWorker", ctx.definition.name, a.confirm);
        return await disconnectWorker(ctx, a._host ?? liveHost(), a);
      },
    },
    listWorkers: {
      description:
        "Record every swamp worker service in the running VM: id, user, url, labels, and whether it runs and enrolled; changes nothing",
      arguments: none,
      execute: (a: Seam, ctx: Context) =>
        listWorkers(ctx, a._host ?? liveHost()),
    },
    disconnectWorkers: {
      description:
        "Stop every swamp worker in the running VM and remove their services and tokens, leaving guest users (requires confirm: true)",
      arguments: Confirm,
      execute: async (a: ConfirmT, ctx: Context) => {
        requireConfirm("disconnectWorkers", ctx.definition.name, a.confirm);
        return await disconnectWorkers(ctx, a._host ?? liveHost());
      },
    },
    sync: {
      description:
        "Record the VM's state and launchd job without changing anything",
      arguments: none,
      execute: (a: Seam, ctx: Context) => sync(ctx, a._host ?? liveHost()),
    },
    delete: {
      description:
        "Stop the VM if it runs, remove its launchd job, and delete its disk (requires confirm: true)",
      arguments: Confirm,
      execute: async (a: ConfirmT, ctx: Context) => {
        requireConfirm("delete", ctx.definition.name, a.confirm);
        return await remove(ctx, a._host ?? liveHost());
      },
    },
  },
};
