/**
 * `@ehazlett/nox/cloud-hypervisor` — one cloud-hypervisor VM on a host.
 *
 * Disks and NICs are wired in from volume and network-lease data with CEL.
 * The VMM process is owned by a pluggable supervisor (systemd today) so the VM
 * outlives the method run and can start at boot.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, pathExists, type Runner, sleep, writeIfChanged } from "./_lib/exec.ts";
import { ChClient } from "./_lib/chapi.ts";
import { buildSeedIso, type CloudInitOptions, type GuestNic, renderMetaData, renderNetworkConfig, renderUserData } from "./_lib/cloudinit.ts";
import { tapName } from "./_lib/ipam.ts";
import { fingerprintOfLine, generateSshKeypair } from "./_lib/sshkey.ts";
import { AbsPath, DEFAULT_DATA_DIR, layout, requireHypervisorHost, ResourceName } from "./_lib/paths.ts";
import { chPaths, DEFAULT_CH_VERSION, firmwarePath, hostArch } from "./_lib/artifacts.ts";
import { unitName } from "./_lib/supervisor/systemd.ts";
import { type ProcessStatus, type Supervisor, supervisorFor, type SupervisorHandle, SupervisorHandleSchema, SupervisorKind } from "./_lib/supervisor/mod.ts";

const NoComma = z.string().refine((s) => !s.includes(","), "must not contain ','");

const DiskSchema = z.object({
  path: AbsPath.pipe(NoComma).describe("Disk file, usually ${{ data.latest(\"<volume>\", \"volume\").attributes.path }}"),
  serial: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/).optional(),
  readonly: z.boolean().default(false),
});

/** NIC config; a network `lease` record can be passed as-is (extra fields ignored). */
const NicSchema = z.looseObject({
  bridge: z.string().regex(/^[a-zA-Z0-9_-]{1,15}$/),
  mac: z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/),
  ip: z.string().optional(),
  prefix: z.number().int().optional(),
  gateway: z.string().optional(),
  nameservers: z.array(z.string()).optional(),
});

const CloudInitSchema = z.object({
  hostname: z.string().optional().describe("Defaults to the VM name"),
  sshAuthorizedKeys: z.array(z.string()).default([]),
  packages: z.array(z.string()).default([]),
  runcmd: z.array(z.union([z.string(), z.array(z.string())])).default([]),
  userData: z.string().optional().describe("Raw user-data; replaces the generated #cloud-config"),
});

const GlobalArgsSchema = z.object({
  worker: z.string().optional().describe("swamp worker name of the host (set by create-vm); defaults to the hostname"),
  vcpus: z.number().int().min(1).max(254).default(2),
  memoryMb: z.number().int().min(256).default(2048),
  disks: z.array(DiskSchema).default([]).describe("First disk is the boot disk; required by create/update"),
  nics: z.array(NicSchema).default([]),
  cloudInit: CloudInitSchema.default({ sshAuthorizedKeys: [], packages: [], runcmd: [] }),
  autostart: z.boolean().default(true).describe("Start the VM when the host boots"),
  stopTimeoutSeconds: z.number().int().min(1).default(60).describe("Grace period for ACPI shutdown before a hard stop"),
  supervisor: SupervisorKind.default("systemd"),
  cloudHypervisorVersion: z.string().default(DEFAULT_CH_VERSION).describe("nox-installed release to run (see host.install)"),
  firmware: AbsPath.optional().describe("Override firmware (default: nox-installed for the host's architecture)"),
  chBinary: AbsPath.optional().describe("Override the VMM binary (default: nox-installed for cloudHypervisorVersion)"),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const VmState = z.enum(["created", "starting", "running", "paused", "stopping", "stopped", "failed", "absent"]);

const VmSchema = z.object({
  name: z.string(),
  host: z.string(),
  worker: z.string().describe("swamp worker to target for this VM's methods"),
  state: VmState,
  vmmState: z.string().nullable(),
  pid: z.number().nullable(),
  supervisor: SupervisorHandleSchema,
  autostart: z.boolean(),
  vcpus: z.number(),
  memoryMb: z.number(),
  vmDir: z.string(),
  apiSocket: z.string(),
  consoleLog: z.string(),
  disks: z.array(z.object({ path: z.string(), serial: z.string(), readonly: z.boolean() })),
  nics: z.array(z.object({ tap: z.string(), bridge: z.string(), mac: z.string(), ip: z.string().nullable() })),
  ip: z.string().nullable(),
  configHash: z.string(),
  launchedConfigHash: z.string().nullable(),
  restartRequired: z.boolean(),
  consoleKey: z.object({ publicKey: z.string(), fingerprint: z.string() }).nullable()
    .describe("Public half of the VM's console key (the private half is in the consoleKey resource)"),
  lastError: z.string().nullable(),
  syncedAt: z.string(),
});
type VmData = z.infer<typeof VmSchema>;

/** Vault that holds every VM's console private key. */
export const CONSOLE_KEY_VAULT = "nox-vm-keys";
/** Public half of the console key, kept in the VM dir so update/resize keep it in cloud-init. */
const CONSOLE_PUB = "console.pub";

const ConsoleKeySchema = z.object({
  publicKey: z.string(),
  fingerprint: z.string(),
  createdAt: z.string(),
  privateKey: z.string().meta({ sensitive: true }).describe("OpenSSH private key; stored in the nox-vm-keys vault"),
});

type Logger = {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
};
type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: Logger;
  signal?: AbortSignal;
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  createFileWriter: (spec: string, name: string) => { writeText(t: string): Promise<{ name: string }> };
  _runner?: Runner;
  _supervisor?: Supervisor;
  _ch?: ChClient;
};

/** Everything needed to launch, derived from globals. */
export interface Plan {
  name: string;
  dir: string;
  apiSocket: string;
  consoleLog: string;
  seedIso: string;
  command: string[];
  preStart: string;
  postStop: string;
  disks: VmData["disks"];
  nics: VmData["nics"];
  cloudInit: CloudInitOptions;
  guestNics: GuestNic[];
  hash: string;
  chBinary: string;
  firmware: string;
}

async function sha256(s: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Build the launch plan. Pure apart from hashing; exported for tests. */
export async function buildPlan(
  name: string,
  g: GlobalArgs,
  instanceId: string,
  arch: "x86_64" | "aarch64" = hostArch(),
): Promise<Plan> {
  const chBinary = g.chBinary ?? chPaths(g.cloudHypervisorVersion).vmm;
  const firmware = g.firmware ?? firmwarePath(arch);
  const dir = layout(g.dataDir).vmDir(name);
  const apiSocket = `${dir}/api.sock`;
  const consoleLog = `${dir}/console.log`;
  const seedIso = `${dir}/cloudinit.iso`;
  const disks = g.disks.map((d, i) => ({
    path: d.path,
    serial: d.serial ?? `${name}-${i}`.slice(0, 20),
    readonly: d.readonly,
  }));
  const nics = await Promise.all(g.nics.map(async (n, i) => ({
    tap: await tapName(name, i),
    bridge: n.bridge,
    mac: n.mac,
    ip: n.ip ?? null,
  })));
  const command = [
    chBinary,
    "--api-socket",
    `path=${apiSocket}`,
    "--firmware",
    firmware,
    "--cpus",
    `boot=${g.vcpus}`,
    "--memory",
    `size=${g.memoryMb}M`,
    "--disk",
    ...disks.map((d, i) =>
      `path=${d.path},id=disk${i},image_type=raw,sparse=on,serial=${d.serial}${d.readonly ? ",readonly=on" : ""}`
    ),
    `path=${seedIso},id=seed,image_type=raw,readonly=on`,
    ...(nics.length ? ["--net", ...nics.map((n, i) => `tap=${n.tap},mac=${n.mac},id=net${i}`)] : []),
    "--rng",
    "src=/dev/urandom",
    "--serial",
    `file=${consoleLog}`,
    "--console",
    "off",
    "--log-file",
    `${dir}/hypervisor.log`,
  ];
  const preStart = [
    `rm -f ${apiSocket}`,
    ...nics.flatMap((n) => [
      `i=0; while ! ip link show dev ${n.bridge} >/dev/null 2>&1; do i=$((i+1)); if [ "$i" -ge 30 ]; then echo "bridge ${n.bridge} not found" >&2; exit 1; fi; sleep 1; done`,
      `ip link del dev ${n.tap} 2>/dev/null || true`,
      `ip tuntap add dev ${n.tap} mode tap`,
      `ip link set dev ${n.tap} master ${n.bridge}`,
      `ip link set dev ${n.tap} up`,
    ]),
  ].join("\n");
  const postStop = [
    ...nics.map((n) => `ip link del dev ${n.tap} 2>/dev/null || true`),
    `rm -f ${apiSocket}`,
  ].join("\n");
  const cloudInit: CloudInitOptions = {
    hostname: g.cloudInit.hostname ?? name,
    instanceId,
    sshAuthorizedKeys: g.cloudInit.sshAuthorizedKeys,
    packages: g.cloudInit.packages,
    runcmd: g.cloudInit.runcmd,
    userData: g.cloudInit.userData,
  };
  const guestNics: GuestNic[] = g.nics.map((n) => ({
    mac: n.mac,
    ip: n.ip,
    prefix: n.prefix,
    gateway: n.gateway,
    nameservers: n.nameservers,
  }));
  const hash = await sha256(JSON.stringify({
    command,
    preStart,
    postStop,
    meta: renderMetaData(cloudInit),
    user: renderUserData(cloudInit),
    net: renderNetworkConfig(guestNics),
  }));
  return {
    name,
    dir,
    apiSocket,
    consoleLog,
    seedIso,
    command,
    preStart,
    postStop,
    disks,
    nics,
    cloudInit,
    guestNics,
    hash,
    chBinary,
    firmware,
  };
}

function vmName(ctx: Ctx): string {
  return ResourceName.parse(ctx.definition.name);
}

async function readText(path: string): Promise<string | null> {
  try {
    return (await Deno.readTextFile(path)).trim();
  } catch {
    return null;
  }
}

function deps(ctx: Ctx, kind: SupervisorKind): { runner: Runner; sup: Supervisor } {
  const runner = ctx._runner ?? denoRunner;
  return { runner, sup: ctx._supervisor ?? supervisorFor(kind, runner) };
}

/** Combine supervisor and VMM state into a single VM state. */
export function deriveState(ps: ProcessStatus, vmmState: string | null): VmData["state"] {
  switch (ps.state) {
    case "running":
      return vmmState === "Paused" ? "paused" : vmmState === "Running" ? "running" : "starting";
    case "starting":
      return "starting";
    case "stopping":
      return "stopping";
    case "failed":
      return "failed";
    case "absent":
      return "absent";
    default:
      return "stopped";
  }
}

async function observe(
  ctx: Ctx,
  h: SupervisorHandle,
  sup: Supervisor,
  overrides: Partial<VmData> = {},
): Promise<VmData> {
  const name = vmName(ctx);
  const g = ctx.globalArgs;
  const dir = layout(g.dataDir).vmDir(name);
  const prev = (await ctx.readResource("vm")) as VmData | null;
  const ps = await sup.status(h);
  let vmmState: string | null = null;
  if (ps.state === "running") {
    const ch = ctx._ch ?? new ChClient(`${dir}/api.sock`);
    try {
      vmmState = (await ch.info()).state;
    } catch { /* API not up yet */ }
  }
  const state = deriveState(ps, vmmState);
  const configHash = (await readText(`${dir}/config.hash`)) ?? "";
  const launchedConfigHash = await readText(`${dir}/launched.hash`);
  let lastError: string | null = prev?.lastError ?? null;
  if (state === "failed") {
    const tail = (await sup.logs(h, 20)).trim().split("\n").slice(-20).join("\n");
    const hv = (await readText(`${dir}/hypervisor.log`))?.split("\n").slice(-10).join("\n") ?? "";
    lastError = `${ps.detail ?? "failed"} (exit ${ps.exitCode ?? "?"})\n${hv}\n${tail}`.trim().slice(0, 4000);
  } else if (state === "running") {
    lastError = null;
  }
  let cfg: { vcpus: number; memoryMb: number; disks: VmData["disks"]; nics: VmData["nics"] } | null = null;
  try {
    cfg = JSON.parse(await Deno.readTextFile(`${dir}/vm-config.json`));
  } catch { /* not created */ }
  const nics = cfg?.nics ?? [];
  return {
    name,
    host: Deno.hostname(),
    worker: g.worker ?? prev?.worker ?? Deno.hostname(),
    state,
    vmmState,
    pid: ps.pid ?? null,
    supervisor: h,
    autostart: ps.autostart,
    vcpus: cfg?.vcpus ?? g.vcpus,
    memoryMb: cfg?.memoryMb ?? g.memoryMb,
    vmDir: dir,
    apiSocket: `${dir}/api.sock`,
    consoleLog: `${dir}/console.log`,
    disks: cfg?.disks ?? [],
    nics,
    ip: nics.find((n) => n.ip)?.ip ?? null,
    configHash,
    launchedConfigHash,
    restartRequired: state === "running" && launchedConfigHash !== null && launchedConfigHash !== configHash,
    consoleKey: await readConsolePub(dir),
    lastError,
    syncedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function readConsolePub(dir: string): Promise<VmData["consoleKey"]> {
  const publicKey = await readText(`${dir}/${CONSOLE_PUB}`);
  if (!publicKey) return null;
  const fingerprint = await fingerprintOfLine(publicKey);
  return fingerprint ? { publicKey, fingerprint } : null;
}

/**
 * Make the VM's console keypair if it has none. The public half goes in the
 * VM dir; the private half is only returned, for the caller to write as the
 * sensitive consoleKey resource (it never touches the host's disk). A VM whose
 * console.pub exists but whose resource is missing gets a new pair, since the
 * old private half is gone.
 */
async function ensureConsoleKey(ctx: Ctx, dir: string): Promise<z.infer<typeof ConsoleKeySchema> | null> {
  const pubPath = `${dir}/${CONSOLE_PUB}`;
  if ((await pathExists(pubPath)) && (await ctx.readResource("consoleKey"))) return null;
  const k = await generateSshKeypair(`nox-console@${vmName(ctx)}`);
  await writeIfChanged(pubPath, k.publicKey + "\n", 0o644);
  ctx.logger.info("Made console key {fp}", { fp: k.fingerprint });
  return { publicKey: k.publicKey, fingerprint: k.fingerprint, createdAt: new Date().toISOString(), privateKey: k.privateKey };
}

async function write(ctx: Ctx, data: VmData) {
  return { dataHandles: [await ctx.writeResource("vm", "vm", data)] };
}

async function requireHandle(ctx: Ctx): Promise<SupervisorHandle> {
  const prev = (await ctx.readResource("vm")) as VmData | null;
  if (!prev) throw new Error(`VM ${ctx.definition.name} has not been created; run \`create\` first`);
  return prev.supervisor;
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(1000, signal);
  }
  return await check();
}

/**
 * Write config + seed + supervisor launch files. Shared by create, update and
 * resize; `create` also makes the console key (returned as `newKey`).
 */
async function applyConfig(ctx: Ctx, mintKey = false): Promise<{ data: VmData; newKey: z.infer<typeof ConsoleKeySchema> | null }> {
  await requireHypervisorHost();
  const g = ctx.globalArgs;
  const name = vmName(ctx);
  const { runner, sup } = deps(ctx, g.supervisor);
  const prev = (await ctx.readResource("vm")) as VmData | null;
  if (prev && prev.supervisor.kind !== g.supervisor) {
    throw new Error(
      `VM ${name} is supervised by ${prev.supervisor.kind}; changing supervisor requires delete + create`,
    );
  }
  if (g.disks.length === 0) throw new Error(`VM ${name} needs at least one disk`);
  for (const d of g.disks) {
    if (!(await pathExists(d.path))) throw new Error(`disk ${d.path} does not exist; create the volume first`);
  }
  const dir = layout(g.dataDir).vmDir(name);
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  let instanceId = await readText(`${dir}/instance-id`);
  if (!instanceId) {
    instanceId = `${name}-${crypto.randomUUID().slice(0, 8)}`;
    await Deno.writeTextFile(`${dir}/instance-id`, instanceId + "\n");
  }
  const newKey = mintKey ? await ensureConsoleKey(ctx, dir) : null;
  const consolePub = await readText(`${dir}/${CONSOLE_PUB}`);
  const withKey: GlobalArgs = consolePub && !g.cloudInit.sshAuthorizedKeys.includes(consolePub)
    ? { ...g, cloudInit: { ...g.cloudInit, sshAuthorizedKeys: [...g.cloudInit.sshAuthorizedKeys, consolePub] } }
    : g;
  const plan = await buildPlan(name, withKey, instanceId);
  for (const [what, path] of [["firmware", plan.firmware], ["cloud-hypervisor", plan.chBinary]]) {
    if (!(await pathExists(path))) throw new Error(`${what} ${path} not found; run host.install first`);
  }
  const prevHash = await readText(`${dir}/config.hash`);
  if (prevHash !== plan.hash || !(await pathExists(plan.seedIso))) {
    await buildSeedIso(runner, `${dir}/cloud-init`, plan.seedIso, plan.cloudInit, plan.guestNics);
  }
  await writeIfChanged(
    `${dir}/vm-config.json`,
    JSON.stringify({ name, vcpus: g.vcpus, memoryMb: g.memoryMb, disks: plan.disks, nics: plan.nics }, null, 2) + "\n",
    0o600,
  );
  await writeIfChanged(`${dir}/config.hash`, plan.hash + "\n");
  // The effective arguments, so resize can change one field without the full definition.
  await writeIfChanged(`${dir}/${SPEC_FILE}`, JSON.stringify(g, null, 2) + "\n", 0o600);
  const handle = await sup.prepare({
    name,
    workDir: dir,
    command: plan.command,
    preStart: plan.preStart,
    postStop: plan.postStop,
    autostart: g.autostart,
    stopTimeoutSeconds: 30,
  });
  const data = await observe(ctx, handle, sup);
  if (data.state === "stopped" || data.state === "absent") data.state = "created";
  if (data.restartRequired) {
    ctx.logger.warning("VM {name} is running an older config; run `restart` to apply", { name });
  }
  return { data, newKey };
}

const SPEC_FILE = "spec.json";

const ResizeArgs = z.object({
  vcpus: z.number().int().min(1).max(254).nullish().describe("New vCPU count (omit to keep)"),
  memoryMb: z.number().int().min(256).nullish().describe("New memory in MiB (omit to keep)"),
});

/** Merge resize args into the saved spec. Exported for tests. */
export function resizedSpec(spec: unknown, args: z.infer<typeof ResizeArgs>): GlobalArgs {
  const base = GlobalArgsSchema.parse(spec);
  return {
    ...base,
    ...(args.vcpus != null ? { vcpus: args.vcpus } : {}),
    ...(args.memoryMb != null ? { memoryMb: args.memoryMb } : {}),
  };
}

async function loadSpec(ctx: Ctx): Promise<unknown> {
  const path = `${layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx))}/${SPEC_FILE}`;
  let text = "";
  try {
    text = await Deno.readTextFile(path);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  try {
    if (text.trim()) return JSON.parse(text);
  } catch {
    ctx.logger.warning("{path} is unreadable; falling back to the definition's arguments", { path });
  }
  if (ctx.globalArgs.disks.length) return ctx.globalArgs;
  throw new Error(`${path} is missing or unreadable and the definition has no disks; re-run create-vm for this VM`);
}

const StartArgs = z.object({
  waitSeconds: z.number().int().min(0).default(60).describe("Wait for the VMM to report Running"),
});
const StopArgs = z.object({
  force: z.boolean().default(false).describe("Skip ACPI shutdown and stop the process immediately"),
  timeoutSeconds: z.number().int().min(1).optional().describe("Override stopTimeoutSeconds"),
});
const DeleteArgs = z.object({
  force: z.boolean().default(false).describe(
    "Delete even if the VM is running: stop the VMM at once (no guest shutdown); the disk is deleted next anyway",
  ),
});
const ConsoleArgs = z.object({
  lines: z.number().int().min(1).max(5000).default(200),
});

async function doStart(ctx: Ctx, args: z.infer<typeof StartArgs>): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
  const ch = ctx._ch ?? new ChClient(`${dir}/api.sock`);
  const before = await sup.status(h);
  if (before.state !== "running") {
    await sup.start(h);
    const hash = await readText(`${dir}/config.hash`);
    if (hash) await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
  }
  if (args.waitSeconds > 0) {
    const ok = await waitFor(async () => {
      const s = await sup.status(h);
      if (s.state === "failed" || s.state === "stopped") return true;
      try {
        return (await ch.info()).state === "Running";
      } catch {
        return false;
      }
    }, args.waitSeconds * 1000, ctx.signal);
    if (!ok) ctx.logger.warning("VM did not report Running within {s}s", { s: args.waitSeconds });
  }
  const data = await observe(ctx, h, sup);
  if (data.state === "failed" || data.state === "stopped") {
    throw new Error(`VM ${data.name} failed to start: ${data.lastError ?? data.state}`);
  }
  return data;
}

async function doStop(ctx: Ctx, args: z.infer<typeof StopArgs>): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
  const ch = ctx._ch ?? new ChClient(`${dir}/api.sock`);
  const timeout = (args.timeoutSeconds ?? ctx.globalArgs.stopTimeoutSeconds) * 1000;
  const isDown = async () => {
    const s = (await sup.status(h)).state;
    return s !== "running" && s !== "stopping" && s !== "starting";
  };
  if (!(await isDown())) {
    if (!args.force) {
      try {
        await ch.powerButton();
        ctx.logger.info("Sent ACPI power button; waiting up to {s}s", { s: timeout / 1000 });
      } catch (err) {
        ctx.logger.warning("ACPI shutdown failed: {err}", { err: String(err) });
      }
      if (!(await waitFor(isDown, timeout, ctx.signal))) {
        ctx.logger.warning("Guest did not power off in time; stopping the VMM");
      }
    }
    if (!(await isDown())) await sup.stop(h);
  }
  await Deno.remove(`${dir}/launched.hash`).catch(() => {});
  return await observe(ctx, h, sup);
}

/** VM behavior definition. */
export const behavior = {
  type: "@ehazlett/nox/cloud-hypervisor",
  version: "2026.11.04.3",
  globalArguments: GlobalArgsSchema,
  resources: {
    vm: {
      description: "VM placement, process/VMM state, devices and config drift",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
    consoleKey: {
      description: "The VM's console SSH key; the private half is kept in the nox-vm-keys vault",
      schema: ConsoleKeySchema,
      vaultName: CONSOLE_KEY_VAULT,
      lifetime: "infinite",
      garbageCollection: 2,
    },
  },
  files: {
    console: {
      description: "Serial console and supervisor log tail",
      contentType: "text/plain",
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: {
    create: {
      description: "Write VM config, cloud-init seed and supervisor unit (does not start). Idempotent.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const { data, newKey } = await applyConfig(ctx, true);
        const out = await write(ctx, data);
        if (newKey) out.dataHandles.push(await ctx.writeResource("consoleKey", "consoleKey", newKey));
        return out;
      },
    },
    update: {
      description:
        "Re-apply the definition (CPU, memory, disks, NICs, cloud-init). A running VM keeps its old config until `restart`.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHandle(ctx);
        return await write(ctx, (await applyConfig(ctx)).data);
      },
    },
    resize: {
      description:
        "Change vCPUs and/or memory, keeping disks, NICs and cloud-init from the spec saved on the host. A running VM picks it up on `restart`. Note: `update` re-applies the definition's own arguments.",
      arguments: ResizeArgs,
      execute: async (args: z.infer<typeof ResizeArgs>, ctx: Ctx) => {
        await requireHandle(ctx);
        const next = resizedSpec(await loadSpec(ctx), args);
        ctx.logger.info("Resizing {name} to {vcpus} vCPU / {mem} MiB", {
          name: vmName(ctx),
          vcpus: next.vcpus,
          mem: next.memoryMb,
        });
        return await write(ctx, (await applyConfig({ ...ctx, globalArgs: next })).data);
      },
    },
    start: {
      description: "Start the VM and wait for the VMM to report Running",
      arguments: StartArgs,
      execute: async (args: z.infer<typeof StartArgs>, ctx: Ctx) => await write(ctx, await doStart(ctx, args)),
    },
    stop: {
      description: "ACPI shutdown, then hard-stop after the timeout",
      arguments: StopArgs,
      execute: async (args: z.infer<typeof StopArgs>, ctx: Ctx) => await write(ctx, await doStop(ctx, args)),
    },
    restart: {
      description: "Stop then start (applies config changes from `update`)",
      arguments: StopArgs.extend(StartArgs.shape),
      execute: async (args: z.infer<typeof StopArgs> & z.infer<typeof StartArgs>, ctx: Ctx) => {
        await doStop(ctx, args);
        return await write(ctx, await doStart(ctx, args));
      },
    },
    reboot: {
      description: "Guest reboot via the VMM (no config change)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        await (ctx._ch ?? new ChClient(`${dir}/api.sock`)).reboot();
        return await write(ctx, await observe(ctx, h, sup));
      },
    },
    pause: {
      description: "Pause vCPUs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        await (ctx._ch ?? new ChClient(`${dir}/api.sock`)).pause();
        return await write(ctx, await observe(ctx, h, sup));
      },
    },
    resume: {
      description: "Resume vCPUs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        await (ctx._ch ?? new ChClient(`${dir}/api.sock`)).resume();
        return await write(ctx, await observe(ctx, h, sup));
      },
    },
    sync: {
      description: "Refresh process/VMM state; captures the log tail when the VM has failed",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        return await write(ctx, await observe(ctx, h, sup));
      },
    },
    console: {
      description: "Capture the serial console and supervisor log tail as a file",
      arguments: ConsoleArgs,
      execute: async (args: z.infer<typeof ConsoleArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        const consoleTail = ((await readText(`${dir}/console.log`)) ?? "").split("\n").slice(-args.lines).join("\n");
        const journal = await sup.logs(h, args.lines);
        const text = `== serial console (${dir}/console.log) ==\n${consoleTail}\n\n== supervisor log ==\n${journal}\n`;
        const handle = await ctx.createFileWriter("console", "console").writeText(text);
        return { dataHandles: [handle] };
      },
    },
    delete: {
      description:
        "Remove the VM's supervisor unit and runtime dir; with force, a running VM is stopped at once first. Volumes and leases are left for their own behaviors.",
      arguments: DeleteArgs,
      execute: async (args: z.infer<typeof DeleteArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const prev = (await ctx.readResource("vm")) as VmData | null;
        const name = vmName(ctx);
        const h: SupervisorHandle = prev?.supervisor ??
          { kind: ctx.globalArgs.supervisor, ref: unitName(name) };
        const { sup } = deps(ctx, h.kind);
        const s = await sup.status(h);
        if (s.state === "running" || s.state === "starting" || s.state === "stopping") {
          if (!args.force) throw new Error(`VM ${name} is ${s.state}; stop it first or pass force`);
          ctx.logger.info("Force-stopping {name} before deleting it", { name });
          if (prev) await doStop(ctx, { force: true });
        }
        await sup.remove(h);
        await Deno.remove(layout(ctx.globalArgs.dataDir).vmDir(name), { recursive: true }).catch(() => {});
        await ctx.deleteResource("vm");
        await ctx.deleteResource("consoleKey").catch(() => {});
        ctx.logger.info("Deleted VM {name}", { name });
        return { dataHandles: [] };
      },
    },
  },
};
