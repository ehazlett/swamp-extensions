/**
 * `@ehazlett/tart/vm` — one Tart VM on the Mac this worker runs on. The
 * behavior's name is the VM's name; its global arguments are the VM's
 * specification.
 *
 * `tart run` blocks for as long as a VM runs, so each VM runs as its own
 * launchd job (`com.ehazlett.tart.<vm>`) in the worker user's domain, and
 * outlives the method that started it.
 *
 * `stop`, `restart`, `suspend`, and `delete` interrupt or destroy a VM, so they
 * refuse to run without `confirm: true`. Every method reads the VM first and
 * does nothing that is already done.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { liveHost, type TartHost } from "./_lib/host.ts";
import {
  type Domain,
  jobLabel,
  type JobState,
  Launchd,
  renderPlist,
  resolveDomain,
} from "./_lib/launchd.ts";
import { setArgs, Tart, type TartSettings, type TartVm } from "./_lib/tart.ts";

/** Schema identifier of a VM record. */
export const VM_SCHEMA = "ehazlett.tart.vm/v1" as const;

const AbsPath = z.string().regex(/^\/[^\0]*$/, "an absolute path");

/** Tart VM names; never starting with `-`, so a name is never read as an option. */
export const VmName = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  "letters, digits, and . _ - only, starting with a letter or digit, at most 63",
);

const VmState = z.enum(["absent", "stopped", "running", "suspended"]);

const Action = z.enum([
  "create",
  "start",
  "stop",
  "restart",
  "suspend",
  "sync",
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

/** The VM's specification. */
export const GlobalArgsSchema = z.object({
  image: z.string().min(1).regex(
    /^[^\s-]\S*$/,
    "no spaces, not starting with -",
  )
    .describe(
      "OCI image to clone (pulled if not cached, e.g. ghcr.io/cirruslabs/macos-sequoia-base:latest) or a local VM",
    ),
  worker: z.string().optional().describe(
    "swamp worker name of the Mac; recorded for workflows to target",
  ),
  cpu: z.number().int().min(1).max(64).optional().describe(
    "vCPUs; the image's when unset",
  ),
  memoryMb: z.number().int().min(1024).optional().describe(
    "Memory in MiB; the image's when unset",
  ),
  diskGb: z.number().int().min(10).optional().describe(
    "Disk size in GB; can only grow; the image's when unset",
  ),
  display: z.string().regex(/^\d{3,5}x\d{3,5}$/, "WIDTHxHEIGHT").optional(),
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
  tartHome: AbsPath.optional().describe(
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

/** Where this extension keeps its files in the worker user's home. */
export function stateDir(home: string): string {
  return `${home}/Library/Application Support/com.ehazlett.tart`;
}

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

/** Where a VM's `tart run` output goes. */
export function logPath(home: string, vm: string): string {
  return `${stateDir(home)}/logs/${vm}.log`;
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
  launchd: Launchd;
  label: string;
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
  const domain: Domain = await resolveDomain(host.run, uid, g.launchdDomain, t);
  return {
    vm,
    g,
    host,
    tart,
    launchd: new Launchd(host.run, domain, t),
    label: jobLabel(vm),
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

/** The plist paths this VM's job could have been written to. */
function plists(s: Session): string[] {
  return [
    plistPath(s.host.home, s.vm, true),
    plistPath(s.host.home, s.vm, false),
  ];
}

/** Write the VM's job and load it, which starts it. */
async function launch(s: Session): Promise<void> {
  const path = plistPath(s.host.home, s.vm, s.g.autostart);
  const log = logPath(s.host.home, s.vm);
  await Promise.all([
    s.host.mkdir(path.slice(0, path.lastIndexOf("/"))),
    s.host.mkdir(log.slice(0, log.lastIndexOf("/"))),
  ]);
  // Rewritten each start, so a changed tartPath, TART_HOME, or flag applies.
  for (const p of plists(s)) if (p !== path) await s.host.remove(p);
  await s.host.writeFile(
    path,
    renderPlist({
      label: s.label,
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

/** Unload the VM's job and remove its property list. */
async function unload(s: Session, keepPlist: boolean): Promise<boolean> {
  const before = await s.launchd.print(s.label);
  await s.launchd.bootout(s.label);
  // An autostart VM keeps its LaunchAgent, so it starts at the next login.
  if (!keepPlist || !s.g.autostart) {
    for (const p of plists(s)) await s.host.remove(p);
  }
  return before.loaded;
}

async function record(
  s: Session,
  ctx: Context,
  action: z.infer<typeof Action>,
  vm: TartVm | null,
  changed: boolean,
): Promise<{ dataHandles: { name: string }[] }> {
  const job = await s.launchd.print(s.label);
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

/** Shut a running VM down and wait for Tart to report it stopped. */
async function stopVm(s: Session): Promise<TartVm> {
  await s.tart.stop(s.vm, s.g.stopTimeoutSeconds);
  let vm: TartVm | null = null;
  await until(s.host, 30_000, POLL_MS, async () => {
    vm = await read(s);
    return vm === null || vm.state !== "running";
  });
  await unload(s, true);
  const now = vm as TartVm | null;
  if (now === null) throw new Error(`VM ${s.vm} disappeared while stopping`);
  if (now.state === "running") {
    throw new Error(`VM ${s.vm} is still running after tart stop`);
  }
  return now;
}

type Seam = { _host?: TartHost };
const Confirm = z.object({
  confirm: z.boolean().default(false).describe(
    "Must be true: this interrupts or destroys the VM",
  ),
});
type ConfirmT = z.infer<typeof Confirm> & Seam;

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
    await s.tart.clone(s.g.image, s.vm, s.g.cloneTimeoutMs);
    vm = await s.tart.get(s.vm);
    await s.tart.set(s.vm, setArgs(vm, settings(s.g)));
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

async function start(ctx: Context, host: TartHost) {
  const s = await open(ctx, host);
  let vm = await read(s);
  if (vm === null) throw missingVm(s);
  if (vm.state === "running") {
    const job = await s.launchd.print(s.label);
    if (job.loaded && !failed(job)) {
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
  version: "2026.11.19.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    vm: {
      description:
        "The VM's state and launchd job after the last method (ehazlett.tart.vm/v1)",
      schema: VmSchema,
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
