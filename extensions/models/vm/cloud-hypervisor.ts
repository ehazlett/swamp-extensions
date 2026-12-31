/**
 * `@ehazlett/vm/cloud-hypervisor` — one cloud-hypervisor VM on a host.
 *
 * Disks and NICs are wired in from volume and network-lease data with CEL.
 * The VMM process is owned by a pluggable supervisor (systemd today) so the VM
 * outlives the method run and can start at boot.
 *
 * @module
 */
import {
  CONSOLE_PUB,
  ensureVmId,
  type KeysData,
  keysHash,
  KeysSchema,
  observeVm,
  readText,
  readVmId,
  SPEC_FILE,
  specWorker,
  type UserKey,
  VM_ID_FILE,
  type VmData,
  VmId,
  vmIdMismatch,
  VmSchema,
} from "./_lib/vmstatus.ts";
export { deriveState, keysHash } from "./_lib/vmstatus.ts";
import { worthWriting } from "../_lib/host/worthwriting.ts";
import { z } from "npm:zod@4";
import { adoptMethod, AdoptRecord } from "../_lib/host/adopt.ts";
import {
  dmCreateZero,
  dmExists,
  dmMapLinear,
  dmName,
  dmOpenCount,
  dmPath,
  dmRemove,
  haveDmsetup,
  renderVolumesUp,
  sectorsOf,
} from "./_lib/dm.ts";
import {
  denoRunner,
  pathExists,
  type Runner,
  sleep,
  writeIfChanged,
} from "../_lib/host/exec.ts";
import { notNew, present } from "./_lib/requirenew.ts";
import { ChClient } from "./_lib/chapi.ts";
import {
  buildSeedIso,
  type CloudInitOptions,
  type GuestNic,
  renderMetaData,
  renderNetworkConfig,
  renderUserData,
} from "./_lib/cloudinit.ts";
import { tapName } from "./_lib/ipam.ts";
import { fingerprintOfLine, generateSshKeypair } from "../_lib/host/sshkey.ts";
import {
  LABEL_RE,
  parsePublicKey,
  renderAuthorizedKeys,
  unmanagedKeys,
} from "./_lib/authkeys.ts";
import {
  guestRun,
  isAuthFailure,
  LOGIN_CANDIDATES,
  READ_KEYS,
  withAgent,
  WRITE_KEYS,
} from "./_lib/guestssh.ts";
import { canDeleteKeys, forget, type Vaults } from "../_lib/host/forget.ts";
import {
  AbsPath,
  DEFAULT_DATA_DIR,
  layout,
  nestedKvm,
  oldRootSpelling,
  requireHypervisorHost,
  ResourceName,
} from "../_lib/host/paths.ts";
import {
  chPaths,
  DEFAULT_CH_VERSION,
  DEFAULT_FW_TAG,
  firmwarePath,
  hostArch,
} from "./_lib/artifacts.ts";
import { readHostConfig } from "./_lib/hostconfig.ts";
import { GUEST_AGENT } from "./_lib/consoleagent.ts";
import {
  agentCheckAndStage,
  agentGetFile,
  agentHomeOf,
  agentPutFile,
  agentRequest,
  agentRun,
  agentSetIp,
  readHostAgent,
} from "../_lib/host/noxagent.ts";
import { unitName } from "./_lib/supervisor/systemd.ts";
import type { LaunchConfig } from "./_lib/supervisor/types.ts";
import {
  emptyMigration,
  type Export,
  ExportSchema,
  INCOMING_MARKER,
  incomingDropInPath,
  MIGRATE_BIN,
  MIGRATE_DIR,
  type Migration,
  MigrationSchema,
  ownAddress,
  pickPort,
  PRECOPY_STATE,
  renderIncomingDropIn,
  sendOutcome,
  streamed,
  targetDiskPath,
} from "./_lib/migrate.ts";
import {
  type Supervisor,
  supervisorFor,
  type SupervisorHandle,
  SupervisorKind,
} from "./_lib/supervisor/mod.ts";

const NoComma = z.string().refine(
  (s) => !s.includes(","),
  "must not contain ','",
);

const DiskSchema = z.object({
  path: AbsPath.pipe(NoComma).describe(
    'Disk file, usually ${{ data.latest("<volume>", "volume").attributes.path }}',
  ),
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
  mtu: z.number().int().min(576).max(9000).optional().describe(
    "Guest MTU (e.g. 1420 on an overlay network)",
  ),
  isolated: z.boolean().optional().describe(
    "Isolate the bridge port: the VM reaches others only through the host's router (overlay networks)",
  ),
});

const CloudInitSchema = z.object({
  hostname: z.string().optional().describe("Defaults to the VM name"),
  sshAuthorizedKeys: z.array(z.string()).default([]),
  packages: z.array(z.string()).default([]),
  runcmd: z.array(z.union([z.string(), z.array(z.string())])).default([]),
  userData: z.string().optional().describe(
    "Raw user-data; replaces the generated #cloud-config",
  ),
});

const GlobalArgsSchema = z.object({
  worker: z.string().optional().describe(
    "swamp worker name of the host (set by create-vm); defaults to the hostname",
  ),
  vcpus: z.number().int().min(1).max(254).default(2),
  memoryMb: z.number().int().min(256).default(2048),
  disks: z.array(DiskSchema).default([]).describe(
    "First disk is the boot disk; required by create/update",
  ),
  nics: z.array(NicSchema).default([]),
  cloudInit: CloudInitSchema.default({
    sshAuthorizedKeys: [],
    packages: [],
    runcmd: [],
  }),
  loginUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).nullish()
    .describe(
      "The image's default user, which cloud-init gives the SSH keys (found by trying common names when unset)",
    ),
  autostart: z.boolean().default(true).describe(
    "Start the VM when the host boots",
  ),
  nested: z.boolean().default(false).describe(
    "Nested virtualization: the guest gets vmx/svm and can run its own VMs with KVM (x86_64, on a host whose KVM has nested on)",
  ),
  stopTimeoutSeconds: z.number().int().min(1).default(60).describe(
    "Grace period for ACPI shutdown before a hard stop",
  ),
  supervisor: SupervisorKind.default("systemd"),
  firmware: AbsPath.optional().describe(
    "Override firmware (default: the host's selected build, see host.upgrade)",
  ),
  chBinary: AbsPath.optional().describe(
    "Override the VMM binary (default: the host's selected cloud-hypervisor, see host.upgrade)",
  ),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Vault that holds every VM's console private key. */
export const CONSOLE_KEY_VAULT = "vm-keys";

/** What forgetting a VM's data needs of the method context. */
type ForgetVmCtx = Pick<
  Ctx,
  "definition" | "logger" | "queryData" | "deleteResource" | "vaultService"
>;

/**
 * Forget a VM whose unit and dir are gone: its vm, keys and migration data,
 * and its console key with the key's vault entries when this method runs where
 * the vaults are (the serve). On a worker, which can't delete vault keys, the
 * consoleKey and migration records stay for `forget` to clean up on the
 * serve. Returns whether the console key went. Exported for tests.
 */
export async function forgetVm(ctx: ForgetVmCtx): Promise<boolean> {
  for (const r of ["vm", "keys"]) {
    await ctx.deleteResource(r).catch(() => {});
  }
  if (!canDeleteKeys(ctx)) {
    ctx.logger.info(
      "{name}'s console key stays in the vault until forget runs on the serve",
      { name: ctx.definition.name },
    );
    return false;
  }
  await forget(ctx, behavior.type, "migration", "token");
  await forget(ctx, behavior.type, "consoleKey");
  return true;
}

const ConsoleKeySchema = z.object({
  publicKey: z.string(),
  fingerprint: z.string(),
  createdAt: z.string(),
  privateKey: z.string().meta({ sensitive: true }).describe(
    "OpenSSH private key; stored in the vm-keys vault",
  ),
});

/** Label a key from its comment, else key-N. */
function labelFor(line: string, i: number, taken: Set<string>): string {
  const c = line.trim().split(/\s+/).slice(2).join("-").replace(
    /[^A-Za-z0-9._@+-]/g,
    "",
  ).slice(0, 64);
  let l = c && LABEL_RE.test(c) ? c : `key-${i + 1}`;
  for (let n = 2; taken.has(l); n++) l = `${l.replace(/-\d+$/, "")}-${n}`;
  taken.add(l);
  return l;
}

/** Turn create-time authorized keys into labelled user keys. Exported for tests. */
export async function initialKeys(
  lines: string[],
  consolePub: string | null,
  at: string,
): Promise<UserKey[]> {
  const taken = new Set<string>();
  const seen = new Set<string>();
  const consoleFp = consolePub ? await fingerprintOfLine(consolePub) : null;
  const out: UserKey[] = [];
  for (const [i, line] of lines.entries()) {
    let k;
    try {
      k = await parsePublicKey(line);
    } catch {
      continue;
    }
    if (k.fingerprint === consoleFp || seen.has(k.fingerprint)) continue;
    seen.add(k.fingerprint);
    out.push({
      label: labelFor(line, i, taken),
      ...k,
      addedAt: at,
      addedBy: null,
    });
  }
  return out;
}

type Logger = {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
};
type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: Logger;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  queryData: (predicate: string) => Promise<unknown[]>;
  /** swamp's vault service: `delete` only on the serve, not a worker. */
  vaultService?: Partial<Vaults>;
  createFileWriter: (
    spec: string,
    name: string,
  ) => { writeText(t: string): Promise<{ name: string }> };
  _runner?: Runner;
  _supervisor?: Supervisor;
  _ch?: ChClient;
};

/** Everything needed to launch, derived from globals. */
/** A durable volume attached to this VM: its block device on this host and the serial the guest sees. */
export const AttachedVolumeSchema = z.object({
  name: ResourceName,
  /** What the VM opens: its device-mapper device, /dev/mapper/nox-<serial>. */
  path: AbsPath.pipe(NoComma),
  serial: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/),
  /** The volume's own block device on this host (Strata's /dev/ublkbN); null while it's moving here. */
  device: AbsPath.nullish(),
});
export type AttachedVolume = z.infer<typeof AttachedVolumeSchema>;

/** The VM's attached volumes, kept in its dir beside the spec (so update, resize and restart keep them). */
const VOLUMES_FILE = "volumes.json";

async function readVolumes(dir: string): Promise<AttachedVolume[]> {
  try {
    return z.array(AttachedVolumeSchema).parse(
      JSON.parse(await Deno.readTextFile(`${dir}/${VOLUMES_FILE}`)),
    );
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return [];
    throw new Error(
      `${dir}/${VOLUMES_FILE} is unreadable: ${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}

async function writeVolumes(
  dir: string,
  vols: AttachedVolume[],
): Promise<void> {
  const path = `${dir}/${VOLUMES_FILE}`;
  if (!vols.length) return await Deno.remove(path).catch(() => {});
  await Deno.writeTextFile(
    `${path}.tmp`,
    JSON.stringify(vols, null, 2) + "\n",
    { mode: 0o600 },
  );
  await Deno.rename(`${path}.tmp`, path);
}

const AttachVolumeArgs = z.object({
  name: ResourceName.describe("The volume's name"),
  device: AbsPath.pipe(NoComma).describe(
    "Its block device on this host (from its provider's attach)",
  ),
  serial: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/).describe(
    "The serial the guest sees (virtio-<serial>)",
  ),
});
const MapVolumesArgs = z.object({
  volumes: z.array(z.object({ name: ResourceName, device: AbsPath })).describe(
    "Each moved volume's block device on this host",
  ),
});
const DetachVolumeArgs = z.object({
  name: ResourceName.describe("The volume's name"),
  waitSeconds: z.number().int().min(0).default(60).describe(
    "How long to wait for the guest to let go of the disk",
  ),
});

/**
 * Give the VM a durable volume: saved in volumes.json (so every later config
 * has it) and, while the VM runs, hot-plugged. The running VM then matches its
 * config, so it needs no restart. Idempotent.
 */
async function attachVolume(
  ctx: Ctx,
  a: z.infer<typeof AttachVolumeArgs>,
): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const dir = vmDirOf(ctx);
  // Through the runner, as the host's other checks: the extension's own stat can't see /dev.
  const runner = ctx._runner ?? denoRunner;
  if (
    (await runner.run("test", ["-b", a.device], { allowFailure: true }))
      .code !== 0
  ) {
    throw new Error(
      `${a.device} isn't a block device on this host; the volume isn't attached here`,
    );
  }
  if (!(await haveDmsetup(runner))) {
    throw new Error(
      "dmsetup isn't on this host; install it (the dmsetup package) to attach volumes",
    );
  }
  // The VM opens the mapping, never the device itself: a live migration can then move the volume under it.
  await dmMapLinear(runner, dmName(a.serial), a.device);
  const args: AttachedVolume = {
    name: a.name,
    path: dmPath(a.serial),
    serial: a.serial,
    device: a.device,
  };
  const vols = await readVolumes(dir);
  const other = vols.find((v) =>
    v.name !== args.name && (v.serial === args.serial || v.path === args.path)
  );
  if (other) {
    throw new Error(
      `${
        vmName(ctx)
      } already has volume ${other.name} as ${other.serial} (${other.path})`,
    );
  }
  const next = [...vols.filter((v) => v.name !== args.name), args];
  const running = (await sup.status(h)).state === "running";
  const launchedBefore = await readText(`${dir}/launched.hash`);
  const hashBefore = await readText(`${dir}/config.hash`);
  await writeVolumes(dir, next);
  const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
  const specCtx = {
    ...ctx,
    globalArgs: {
      ...spec,
      worker: spec.worker ?? ctx.globalArgs.worker,
      dataDir: ctx.globalArgs.dataDir,
    },
  };
  const { data } = await applyConfig(specCtx, false, running);
  if (!running) {
    ctx.logger.info(
      "{vm}: volume {name} ({path}) is attached from its next start",
      { vm: vmName(ctx), name: args.name, path: args.path },
    );
    return data;
  }
  const ch = new ChClient(`${dir}/api.sock`);
  if (!(await ch.diskIds()).includes(args.serial)) {
    try {
      await ch.addDisk({
        path: args.path,
        id: args.serial,
        serial: args.serial,
      });
    } catch (err) {
      // Not plugged in: don't leave it in the config either.
      await writeVolumes(dir, vols);
      await applyConfig(specCtx, false, true).catch(() => {});
      throw err;
    }
  }
  ctx.logger.info("{vm}: volume {name} plugged in as virtio-{serial}", {
    vm: vmName(ctx),
    name: args.name,
    serial: args.serial,
  });
  const hash = await readText(`${dir}/config.hash`);
  if (hash && launchedBefore !== null && launchedBefore === hashBefore) {
    await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
  }
  return await observe(ctx, h, sup);
}

/**
 * Map each listed volume in from its device on this host (created, or its
 * table replaced under any opener) and record the device in volumes.json and
 * the unit's volumes-up, for later starts.
 */
async function mapVolumesHere(
  ctx: Ctx,
  args: z.infer<typeof MapVolumesArgs>,
): Promise<void> {
  await requireHypervisorHost();
  const runner = ctx._runner ?? denoRunner;
  const dir = vmDirOf(ctx);
  const vols = await readVolumes(dir);
  for (const m of args.volumes) {
    const v = vols.find((x) => x.name === m.name);
    if (!v) throw new Error(`${vmName(ctx)} has no volume ${m.name} here`);
    if (
      (await runner.run("test", ["-b", m.device], { allowFailure: true }))
        .code !== 0
    ) throw new Error(`${m.device} isn't a block device on this host`);
    await dmMapLinear(runner, dmName(v.serial), m.device);
    v.device = m.device;
    ctx.logger.info("Volume {name} is mapped in ({device})", {
      name: m.name,
      device: m.device,
    });
  }
  await writeVolumes(dir, vols);
  await writeIfChanged(`${dir}/volumes-up.sh`, renderVolumesUp(vols), 0o700);
}

/**
 * Take a durable volume off the VM: unplugged while it runs (the guest is told
 * and lets go; unmount it first), then left out of its config. Idempotent.
 */
async function detachVolume(
  ctx: Ctx,
  args: z.infer<typeof DetachVolumeArgs>,
): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const dir = vmDirOf(ctx);
  const vols = await readVolumes(dir);
  const v = vols.find((x) => x.name === args.name);
  const running = (await sup.status(h)).state === "running";
  if (running) {
    const ch = new ChClient(`${dir}/api.sock`);
    const serial = v?.serial;
    if (serial && (await ch.diskIds()).includes(serial)) {
      await ch.removeDevice(serial);
      const deadline = Date.now() + args.waitSeconds * 1000;
      while ((await ch.diskIds()).includes(serial)) {
        if (Date.now() > deadline) {
          throw new Error(
            `the guest hasn't let go of ${args.name} (virtio-${serial}) after ${args.waitSeconds} s; unmount it in the guest and try again`,
          );
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      ctx.logger.info("{vm}: volume {name} unplugged", {
        vm: vmName(ctx),
        name: args.name,
      });
    }
  }
  if (!v) return await observe(ctx, h, sup);
  const launchedBefore = await readText(`${dir}/launched.hash`);
  const hashBefore = await readText(`${dir}/config.hash`);
  await writeVolumes(dir, vols.filter((x) => x.name !== args.name));
  const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
  const { data } = await applyConfig(
    {
      ...ctx,
      globalArgs: {
        ...spec,
        worker: spec.worker ?? ctx.globalArgs.worker,
        dataDir: ctx.globalArgs.dataDir,
      },
    },
    false,
    running,
  );
  // Its mapping goes, so its provider can stop or move the device.
  if (v.path.startsWith("/dev/mapper/")) {
    await dmRemove(ctx._runner ?? denoRunner, dmName(v.serial));
  }
  if (!running) return data;
  const hash = await readText(`${dir}/config.hash`);
  if (hash && launchedBefore !== null && launchedBefore === hashBefore) {
    await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
  }
  return await observe(ctx, h, sup);
}

export interface Plan {
  name: string;
  dir: string;
  apiSocket: string;
  consoleLog: string;
  seedIso: string;
  command: string[];
  disks: VmData["disks"];
  volumes: AttachedVolume[];
  nics: VmData["nics"];
  cloudInit: CloudInitOptions;
  guestNics: GuestNic[];
  hash: string;
  chBinary: string;
  firmware: string;
  /** The steps around the VMM (taps, graceful stop, cleanup, disk sync), for nox-host. Not in `hash`: legacyStepText's text stands in for it. */
  launch: LaunchConfig;
  /** The host-selected versions in this plan (null where an override path is used). */
  chVersion: string | null;
  firmwareTag: string | null;
}

/** The host's selected component versions (see host.upgrade). */
export interface HostSelection {
  ch: string;
  fw: string;
}

async function sha256(s: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The text of the shell steps a VM's unit ran before nox-host (frozen): only
 * an input to the config hash, never written or run. A VM's hash covers what
 * its taps are (these strings say it), and it must not change for VMs that
 * launched with the scripts, or every VM would show "restart required".
 * Exported for tests.
 */
export function legacyStepText(
  apiSocket: string,
  vsockSocket: string,
  nics: { tap: string; bridge: string }[],
  isolated: Set<string>,
): { preStart: string; postStop: string } {
  const preStart = [
    `rm -f ${apiSocket} ${vsockSocket}`,
    ...nics.flatMap((n) => [
      `i=0; while ! ip link show dev ${n.bridge} >/dev/null 2>&1; do i=$((i+1)); if [ "$i" -ge 30 ]; then echo "bridge ${n.bridge} not found" >&2; exit 1; fi; sleep 1; done`,
      `ip link del dev ${n.tap} 2>/dev/null || true`,
      `ip tuntap add dev ${n.tap} mode tap`,
      `ip link set dev ${n.tap} master ${n.bridge}`,
      ...(isolated.has(n.tap)
        ? [`bridge link set dev ${n.tap} isolated on`]
        : []),
      `ip link set dev ${n.tap} up`,
    ]),
  ].join("\n");
  const postStop = [
    ...nics.map((n) => `ip link del dev ${n.tap} 2>/dev/null || true`),
    `rm -f ${apiSocket} ${vsockSocket}`,
  ].join("\n");
  return { preStart, postStop };
}

/** Build the launch plan. Pure apart from hashing; exported for tests. */
export async function buildPlan(
  name: string,
  g: GlobalArgs,
  instanceId: string,
  arch: "x86_64" | "aarch64" = hostArch(),
  sel: HostSelection = { ch: DEFAULT_CH_VERSION, fw: DEFAULT_FW_TAG },
  volumes: AttachedVolume[] = [],
): Promise<Plan> {
  const chBinary = g.chBinary ?? chPaths(sel.ch).vmm;
  const firmware = g.firmware ?? firmwarePath(arch, sel.fw);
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
  const isolated = new Set(
    g.nics.flatMap((n, i) => (n.isolated ? [nics[i].tap] : [])),
  );
  const vsockSocket = `${dir}/vsock.sock`;
  const command = [
    chBinary,
    "--api-socket",
    `path=${apiSocket}`,
    "--firmware",
    firmware,
    "--cpus",
    `boot=${g.vcpus}${g.nested ? ",nested=on" : ""}`,
    "--memory",
    `size=${g.memoryMb}M`,
    "--disk",
    ...disks.map((d, i) =>
      `path=${d.path},id=disk${i},image_type=raw,sparse=on,serial=${d.serial}${
        d.readonly ? ",readonly=on" : ""
      }`
    ),
    // Durable volumes: block devices, by the id they were hot-plugged with.
    ...volumes.map((v) =>
      `path=${v.path},id=${v.serial},image_type=raw,serial=${v.serial}`
    ),
    `path=${seedIso},id=seed,image_type=raw,readonly=on`,
    ...(nics.length
      ? ["--net", ...nics.map((n, i) => `tap=${n.tap},mac=${n.mac},id=net${i}`)]
      : []),
    "--rng",
    "src=/dev/urandom",
    // nox-agent's channel: the host reaches the guest without its network.
    "--vsock",
    `cid=${GUEST_CID},socket=${vsockSocket}`,
    "--serial",
    `file=${consoleLog}`,
    "--console",
    "off",
    "--log-file",
    `${dir}/hypervisor.log`,
  ];
  const cloudInit: CloudInitOptions = {
    hostname: g.cloudInit.hostname ?? name,
    instanceId,
    sshAuthorizedKeys: g.cloudInit.sshAuthorizedKeys,
    packages: g.cloudInit.packages,
    runcmd: g.cloudInit.runcmd,
    userData: g.cloudInit.userData,
    nameservers: g.nics.find((n) => n.nameservers?.length)?.nameservers ?? [],
    noxAgent: true,
  };
  const guestNics: GuestNic[] = g.nics.map((n) => ({
    mac: n.mac,
    ip: n.ip,
    prefix: n.prefix,
    gateway: n.gateway,
    nameservers: n.nameservers,
    mtu: n.mtu,
  }));
  const { preStart, postStop } = legacyStepText(
    apiSocket,
    vsockSocket,
    nics,
    isolated,
  );
  // Over paths spelled with the old roots (/opt/nox, /var/lib/nox): the same config hashes the same
  // before and after its host moves to vm's names, so a move marks no VM "restart required".
  const hash = await sha256(oldRootSpelling(JSON.stringify({
    command,
    preStart,
    postStop,
    meta: renderMetaData(cloudInit),
    // The nox-agent install only runs at first boot, so its script's text can't change a running
    // VM: hash whether the VM gets the agent, not the script (else every launcher change would
    // mark every VM "restart required" for nothing).
    user: renderUserData({ ...cloudInit, noxAgent: false }),
    noxAgent: !!cloudInit.noxAgent,
    net: renderNetworkConfig(guestNics),
  })));
  return {
    name,
    dir,
    apiSocket,
    consoleLog,
    seedIso,
    command,
    disks,
    volumes,
    nics,
    cloudInit,
    guestNics,
    hash,
    chBinary,
    firmware,
    launch: {
      apiSocket,
      vsockSocket,
      nics: nics.map((n) => ({
        tap: n.tap,
        bridge: n.bridge,
        isolated: isolated.has(n.tap),
      })),
      disks: disks.map((d) => d.path),
      stopTimeoutSeconds: g.stopTimeoutSeconds,
      ...(volumes.length ? { volumes: true } : {}),
    },
    chVersion: g.chBinary ? null : sel.ch,
    firmwareTag: g.firmware ? null : sel.fw,
  };
}

function vmName(ctx: Ctx): string {
  return ResourceName.parse(ctx.definition.name);
}

function deps(
  ctx: Ctx,
  kind: SupervisorKind,
): { runner: Runner; sup: Supervisor } {
  const runner = ctx._runner ?? denoRunner;
  return { runner, sup: ctx._supervisor ?? supervisorFor(kind, runner) };
}

async function observe(
  ctx: Ctx,
  h: SupervisorHandle,
  sup: Supervisor,
  overrides: Partial<VmData> = {},
): Promise<VmData> {
  const name = vmName(ctx);
  const g = ctx.globalArgs;
  const prev = (await ctx.readResource("vm")) as VmData | null;
  return {
    ...await observeVm({
      name,
      dir: layout(g.dataDir).vmDir(name),
      worker: g.worker,
      vcpus: g.vcpus,
      memoryMb: g.memoryMb,
      prev,
      h,
      sup,
      ch: ctx._ch,
    }),
    ...overrides,
  };
}

/**
 * Make the VM's console keypair if it has none. The public half goes in the
 * VM dir; the private half is only returned, for the caller to write as the
 * sensitive consoleKey resource (it never touches the host's disk). A VM whose
 * console.pub exists but whose resource is missing gets a new pair, since the
 * old private half is gone.
 */
async function ensureConsoleKey(
  ctx: Ctx,
  dir: string,
): Promise<z.infer<typeof ConsoleKeySchema> | null> {
  const pubPath = `${dir}/${CONSOLE_PUB}`;
  if ((await pathExists(pubPath)) && (await ctx.readResource("consoleKey"))) {
    return null;
  }
  const k = await generateSshKeypair(`vm-console@${vmName(ctx)}`);
  await writeIfChanged(pubPath, k.publicKey + "\n", 0o644);
  ctx.logger.info("Made console key {fp}", { fp: k.fingerprint });
  return {
    publicKey: k.publicKey,
    fingerprint: k.fingerprint,
    createdAt: new Date().toISOString(),
    privateKey: k.privateKey,
  };
}

async function write(ctx: Ctx, data: VmData) {
  // Only sync asks the guest's nox-agent; the other methods keep what it last said (else the VM
  // would look agentless, e.g. to whatever checks agent versions, until the next sync).
  if (data.agent === undefined) {
    const prev = (await ctx.readResource("vm")) as VmData | null;
    data = { ...data, agent: prev?.agent ?? null };
  }
  return { dataHandles: [await ctx.writeResource("vm", "vm", data)] };
}

async function requireHandle(ctx: Ctx): Promise<SupervisorHandle> {
  const prev = (await ctx.readResource("vm")) as VmData | null;
  if (!prev) {
    throw new Error(
      `VM ${ctx.definition.name} has not been created; run \`create\` first`,
    );
  }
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
/**
 * The plan `g` makes on this host now: its console key, attached volumes and
 * the host's selected cloud-hypervisor and firmware. Reads, writes nothing.
 */
async function planOf(
  name: string,
  g: GlobalArgs,
  dir: string,
  instanceId: string,
): Promise<{ plan: Plan; volumes: AttachedVolume[] }> {
  const consolePub = await readText(`${dir}/${CONSOLE_PUB}`);
  const withKey: GlobalArgs =
    consolePub && !g.cloudInit.sshAuthorizedKeys.includes(consolePub)
      ? {
        ...g,
        cloudInit: {
          ...g.cloudInit,
          sshAuthorizedKeys: [...g.cloudInit.sshAuthorizedKeys, consolePub],
        },
      }
      : g;
  const host = await readHostConfig(g.dataDir);
  const volumes = await readVolumes(dir);
  const plan = await buildPlan(name, withKey, instanceId, hostArch(), {
    ch: host.cloudHypervisorVersion,
    fw: host.firmwareTag,
  }, volumes);
  return { plan, volumes };
}

/**
 * The config hash `g` would have if applied now (null for a VM never
 * created here). A method that changes one thing in place (setPrefix,
 * setBridge) compares it, for the spec before its change, with launched.hash:
 * equal, the running VM differs from its new config by that change alone.
 * config.hash can't answer that: after host.upgrade it still names the old
 * cloud-hypervisor and firmware until reapply.
 */
async function hashNow(
  name: string,
  g: GlobalArgs,
  dir: string,
): Promise<string | null> {
  const instanceId = await readText(`${dir}/instance-id`);
  return instanceId ? (await planOf(name, g, dir, instanceId)).plan.hash : null;
}

/**
 * Why a VM can't have nested virtualization on this host (null: it can). cloud-hypervisor's
 * `--cpus nested=on` passes vmx/svm through only when the host's kvm_intel/kvm_amd has nested=Y;
 * without it the guest boots with no /dev/kvm, so vm refuses instead. aarch64 is refused until
 * its nested support (a guest EL2) is tested.
 */
export function nestedRefusal(
  arch: "x86_64" | "aarch64",
  hostNested: boolean,
): string | null {
  if (arch !== "x86_64") {
    return "nested virtualization is x86_64 only for now (aarch64's isn't supported by vm yet)";
  }
  if (!hostNested) {
    return "this host's KVM has nested virtualization off (kvm_intel/kvm_amd nested=N): turn it on (e.g. `options kvm_intel nested=1` in /etc/modprobe.d, then reload the module) and sync the host, or pick a host whose data shows capabilities.nested";
  }
  return null;
}

/**
 * Refuse `nested` on a host that can't give it. A VM already configured here with nested on only
 * gets a warning (the host's module was changed under it), so reapply and update still work.
 */
async function checkNested(
  ctx: Ctx,
  g: GlobalArgs,
  dir: string,
  runner: Runner,
): Promise<void> {
  if (!g.nested) return;
  const why = nestedRefusal(hostArch(), await nestedKvm(runner));
  if (!why) return;
  const here = await readText(`${dir}/vm-config.json`);
  let had = false;
  try {
    had = here ? JSON.parse(here)?.nested === true : false;
  } catch { /* unreadable: treat as new */ }
  if (!had) throw new Error(`VM ${vmName(ctx)}: ${why}`);
  ctx.logger.warning("VM {name} has nested on, but {why}", {
    name: vmName(ctx),
    why,
  });
}

/**
 * `quiet`: the caller brings the running VM in line itself (setPrefix), so no "restart" warning.
 * `wantId` (create): the VM's ID when it has none yet; a VM here with another ID is refused
 * before anything is written.
 */
async function applyConfig(
  ctx: Ctx,
  mintKey = false,
  quiet = false,
  wantId: string | null = null,
): Promise<{ data: VmData; newKey: z.infer<typeof ConsoleKeySchema> | null }> {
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
  if (g.disks.length === 0) {
    throw new Error(`VM ${name} needs at least one disk`);
  }
  for (const d of g.disks) {
    if (!(await pathExists(d.path))) {
      throw new Error(`disk ${d.path} does not exist; create the volume first`);
    }
  }
  const dir = layout(g.dataDir).vmDir(name);
  const idRefused = vmIdMismatch(name, await readVmId(dir), wantId);
  if (idRefused) throw new Error(idRefused);
  await checkNested(ctx, g, dir, runner);
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  await Deno.remove(`${layout(g.dataDir).vms}/.moved/${name}`).catch(() => {});
  await ensureVmId(dir, name, wantId);
  let instanceId = await readText(`${dir}/instance-id`);
  if (!instanceId) {
    instanceId = `${name}-${crypto.randomUUID().slice(0, 8)}`;
    await Deno.writeTextFile(`${dir}/instance-id`, instanceId + "\n");
  }
  const newKey = mintKey ? await ensureConsoleKey(ctx, dir) : null;
  const { plan, volumes } = await planOf(name, g, dir, instanceId);
  await writeIfChanged(`${dir}/volumes-up.sh`, renderVolumesUp(volumes), 0o700);
  for (const v of volumes) {
    if (
      v.device &&
      (await runner.run("test", ["-b", v.device], { allowFailure: true }))
          .code !== 0
    ) {
      ctx.logger.warning(
        "Volume {name}'s device {path} isn't on this host now; {vm} can't start until it is",
        { name: v.name, path: v.device, vm: name },
      );
    }
  }
  for (
    const [what, path] of [["firmware", plan.firmware], [
      "cloud-hypervisor",
      plan.chBinary,
    ]]
  ) {
    if (!(await pathExists(path))) {
      throw new Error(
        `${what} ${path} not found; run the host's install (or upgrade) first`,
      );
    }
  }
  const prevHash = await readText(`${dir}/config.hash`);
  if (prevHash !== plan.hash || !(await pathExists(plan.seedIso))) {
    const agent = (await pathExists(GUEST_AGENT)) ? GUEST_AGENT : null;
    if (!agent) {
      ctx.logger.warning(
        "No nox-agent on this host ({path}); {name} won't have it. Run host install (it puts the pinned helpers in place).",
        { path: GUEST_AGENT, name },
      );
    }
    // The first-boot snippet runs `nox-agent install`; an older build lacks it and the VM would boot
    // without its agent. The host shares the guest's architecture, so the build answers here.
    if (
      agent &&
      (await runner.run(agent, ["install", "-check"], { allowFailure: true }))
          .code !== 0
    ) {
      throw new Error(
        `this host's nox-agent (${agent}) predates \`nox-agent install\`; upgrade the host's helpers first (host upgrade)`,
      );
    }
    await buildSeedIso(
      runner,
      `${dir}/cloud-init`,
      plan.seedIso,
      plan.cloudInit,
      plan.guestNics,
      agent,
    );
  }
  await writeIfChanged(
    `${dir}/vm-config.json`,
    JSON.stringify(
      {
        name,
        vcpus: g.vcpus,
        memoryMb: g.memoryMb,
        disks: plan.disks,
        volumes: plan.volumes,
        nics: plan.nics,
        chVersion: plan.chVersion,
        firmwareTag: plan.firmwareTag,
        ...(g.nested ? { nested: true } : {}),
      },
      null,
      2,
    ) + "\n",
    0o600,
  );
  await writeIfChanged(`${dir}/config.hash`, plan.hash + "\n");
  // The effective arguments, so resize can change one field without the full definition. The
  // worker already recorded here wins: after a live migration the definition still names the
  // old host (a workflow can't rewrite it), but this host's spec names this one.
  const worker = (await specWorker(dir)) ?? g.worker;
  await writeIfChanged(
    `${dir}/${SPEC_FILE}`,
    JSON.stringify({ ...g, worker }, null, 2) + "\n",
    0o600,
  );
  const handle = await sup.prepare({
    name,
    workDir: dir,
    command: plan.command,
    launch: plan.launch,
    autostart: g.autostart,
    // The graceful stop waits up to stopTimeoutSeconds; leave room for the signal after it.
    stopTimeoutSeconds: g.stopTimeoutSeconds + 15,
  });
  const data = await observe(ctx, handle, sup);
  if (data.state === "stopped" || data.state === "absent") {
    data.state = "created";
  }
  if (data.restartRequired && !quiet) {
    ctx.logger.warning(
      "VM {name} is running an older config; run `restart` to apply",
      { name },
    );
  }
  return { data, newKey };
}

const CreateArgs = z.object({
  id: VmId.nullish().describe(
    "The VM's immutable ID (a lowercase UUID v4) when it's new; none: one is made. A VM that already has another ID is refused, nothing changed",
  ),
  requireNew: z.boolean().default(false).describe(
    "Refuse, with nothing changed, when the VM has a record or a directory on this host, whatever its id (default: they are kept and adopted)",
  ),
});

/**
 * What this host and the VM's data already hold under its name: its record,
 * its directory and, with `disk`, its root disk's file where the host keeps
 * new disks (the host's storage path, or the default on a host not set up yet).
 */
async function vmLeftovers(ctx: Ctx, disk: boolean): Promise<string[]> {
  const name = vmName(ctx);
  const { dataDir } = ctx.globalArgs;
  const dir = layout(dataDir).vmDir(name);
  const found: string[] = [];
  if (await ctx.readResource("vm")) found.push("its record");
  if (await present(dir)) found.push(`its directory ${dir}`);
  if (disk) {
    const { storageDir } = await readHostConfig(dataDir);
    const root = layout(storageDir).volumePath(`${name}-root`);
    if (await present(root)) found.push(`its root disk ${root}`);
  }
  return found;
}

const SetPrefixArgs = z.object({
  bridge: z.string().min(1).describe(
    "The bridge of the NIC whose network was resized (e.g. ov-apps; its older name rz-apps names the same bridge)",
  ),
  prefix: z.number().int().min(8).max(30).describe(
    "The network's new prefix length (e.g. 20 for a /20)",
  ),
});

/**
 * A NIC's network was resized: its saved spec and seed get the new prefix and,
 * when the VM runs, its nox-agent changes the guest's netmask in place (the
 * address and everything else stay). The VMM's command doesn't change, so the
 * running VM then matches its config and needs no restart.
 */
async function setPrefix(
  ctx: Ctx,
  args: z.infer<typeof SetPrefixArgs>,
): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const dir = vmDirOf(ctx);
  const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
  // rz-<id> and ov-<id> are one overlay bridge, so a resize works while hosts and VMs are mid-rename.
  const nics = spec.nics.filter((n) => sameBridge(n.bridge, args.bridge));
  if (!nics.length) {
    throw new Error(`${vmName(ctx)} has no NIC on ${args.bridge}`);
  }
  const change = nics.filter((n) => n.prefix !== args.prefix);
  if (!change.length) {
    ctx.logger.info("{name}: its {bridge} NIC already has /{prefix}", {
      name: vmName(ctx),
      bridge: args.bridge,
      prefix: args.prefix,
    });
    return await observe(ctx, h, sup);
  }
  const running = (await sup.status(h)).state === "running";
  if (running) {
    const caps = await agentRequest(`${dir}/vsock.sock`, { op: "hello" }, 5_000)
      .then((r) => r.caps ?? []).catch(() => [] as string[]);
    if (!caps.includes("setprefix")) {
      throw new Error(
        `${
          vmName(ctx)
        }'s nox-agent can't change its netmask in place; update its nox-agent first (upgrade the host's helpers; a sync stages the new agent for the guest's next boot), then run this again`,
      );
    }
  }
  const next: GlobalArgs = {
    ...spec,
    worker: spec.worker ?? ctx.globalArgs.worker,
    dataDir: ctx.globalArgs.dataDir,
    nics: spec.nics.map((
      n,
    ) => (sameBridge(n.bridge, args.bridge)
      ? { ...n, prefix: args.prefix }
      : n)
    ),
  };
  const launchedBefore = await readText(`${dir}/launched.hash`);
  // The running VM ran the spec before this change as it would be applied now (not merely the
  // config.hash on disk, which a host.upgrade leaves stale until reapply).
  const hashBefore = await hashNow(
    vmName(ctx),
    { ...next, nics: spec.nics },
    dir,
  );
  const { data } = await applyConfig(
    { ...ctx, globalArgs: next },
    false,
    running,
  );
  if (!running) {
    ctx.logger.info("{name}: {bridge} is /{prefix} from its next start", {
      name: vmName(ctx),
      bridge: args.bridge,
      prefix: args.prefix,
    });
    return data;
  }
  for (const n of change) {
    if (!n.ip) continue;
    const r = await agentSetIp(`${dir}/vsock.sock`, {
      old: n.ip,
      new: n.ip,
      prefix: args.prefix,
      gateway: n.gateway ?? "",
    });
    if (!r.ok) {
      throw new Error(
        `the guest didn't take /${args.prefix} on ${n.ip}: ${
          r.error ?? "no answer"
        } (its config has it; a restart applies it)`,
      );
    }
    ctx.logger.info("{name}: {ip}/{from} -> /{to} in the guest{out}", {
      name: vmName(ctx),
      ip: n.ip,
      from: n.prefix ?? "?",
      to: args.prefix,
      out: r.output ? ` (${r.output.split("\n").join("; ")})` : "",
    });
  }
  // The guest now runs what its config says. Only when it ran the config from before this change:
  // a VM already waiting for a restart keeps waiting.
  const hash = await readText(`${dir}/config.hash`);
  if (hash && launchedBefore !== null && launchedBefore === hashBefore) {
    await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
  }
  return await observe(ctx, h, sup);
}

const SetBridgeArgs = z.object({
  from: z.string().min(1).describe(
    "The bridge the VM's NICs name now (e.g. rz-apps)",
  ),
  to: z.string().min(1).describe(
    "The bridge they move to, already a bridge on this host (e.g. ov-apps: the same link, renamed)",
  ),
});

/** A running VM whose NICs moved bridge while their taps weren't on the new one yet (see setBridge). */
const BRIDGE_PENDING = "bridge-pending.json";
const BridgePendingSchema = z.object({
  /** launched.hash and config.hash just after the move: the VM ran the old config, nothing else changed. */
  launched: z.string(),
  config: z.string(),
  to: z.string(),
});

/** The bridge a link is enslaved to, from `ip -o link show dev <link>`. Exported for tests. */
export function linkMaster(out: string): string | null {
  return /\bmaster (\S+)/.exec(out)?.[1] ?? null;
}

/**
 * Whether a VM whose NICs moved to `to` may count as running its new config
 * (launched.hash takes the new config.hash): it runs, it ran the config from
 * before the move (a VM already waiting for a restart keeps waiting), and
 * every moved NIC's tap sits on `to` (the link was renamed under it). A tap
 * still on the old bridge is real drift: the VM needs its restart. Exported
 * for tests.
 */
export function bridgeCarries(o: {
  running: boolean;
  launchedBefore: string | null;
  hashBefore: string | null;
  masters: (string | null)[];
  to: string;
}): boolean {
  return o.running && o.launchedBefore !== null &&
    o.launchedBefore === o.hashBefore && o.masters.length > 0 &&
    o.masters.every((m) => m === o.to);
}

/**
 * A bridge was renamed under the VM (rz-<id> to ov-<id>): its NICs naming
 * `from` name `to` in its spec, seed and config. A running VM's taps already
 * sit on the renamed link, so it keeps running and doesn't show "restart
 * required". Run before the rename, or with `to` a different bridge, the VM
 * does show it; once its taps are on `to`, running setBridge again (now a
 * no-op) clears it.
 */
async function setBridge(
  ctx: Ctx,
  args: z.infer<typeof SetBridgeArgs>,
): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { runner, sup } = deps(ctx, h.kind);
  const dir = vmDirOf(ctx);
  const name = vmName(ctx);
  const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
  const running = (await sup.status(h)).state === "running";
  // The taps of the NICs at these indexes in the spec (tap names follow the full list's index).
  const masters = (idx: number[]) =>
    Promise.all(idx.map(async (i) => {
      const tap = await tapName(name, i);
      const r = await runner.run("ip", ["-o", "link", "show", "dev", tap], {
        allowFailure: true,
      });
      return { tap, master: r.code === 0 ? linkMaster(r.stdout) : null };
    }));
  const indexesOn = (bridge: string) =>
    spec.nics.flatMap((n, i) => (n.bridge === bridge ? [i] : []));
  const moved = args.from === args.to ? [] : indexesOn(args.from);
  if (!moved.length) {
    await settleBridgePending(ctx, dir, running, masters, indexesOn);
    ctx.logger.info("{name}: no NIC on {from}; nothing to move", {
      name,
      from: args.from,
    });
    return await observe(ctx, h, sup);
  }
  const isBridge = await runner.run(
    "test",
    ["-d", `/sys/class/net/${args.to}/bridge`],
    { allowFailure: true },
  );
  if (isBridge.code !== 0) {
    throw new Error(
      `${args.to} is not a bridge on this host; rename or create it first, then run this again`,
    );
  }
  const next: GlobalArgs = {
    ...spec,
    worker: spec.worker ?? ctx.globalArgs.worker,
    dataDir: ctx.globalArgs.dataDir,
    nics: spec.nics.map((n) =>
      n.bridge === args.from ? { ...n, bridge: args.to } : n
    ),
  };
  const launchedBefore = await readText(`${dir}/launched.hash`);
  // As setPrefix: the unmoved spec as it would be applied now, so a host.upgrade not yet
  // reapplied (a new VMM or firmware in the new config) keeps the VM at "restart required".
  const hashBefore = await hashNow(name, { ...next, nics: spec.nics }, dir);
  const { data } = await applyConfig(
    { ...ctx, globalArgs: next },
    false,
    running,
  );
  await Deno.remove(`${dir}/${BRIDGE_PENDING}`).catch(() => {});
  if (!running) {
    ctx.logger.info("{name}: {from} -> {to} from its next start", {
      name,
      from: args.from,
      to: args.to,
    });
    return data;
  }
  const hash = await readText(`${dir}/config.hash`);
  const taps = await masters(moved);
  if (
    hash &&
    bridgeCarries({
      running,
      launchedBefore,
      hashBefore,
      masters: taps.map((t) => t.master),
      to: args.to,
    })
  ) {
    await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
    ctx.logger.info(
      "{name}: {from} -> {to}; its taps are on {to}, no restart",
      {
        name,
        from: args.from,
        to: args.to,
      },
    );
    return await observe(ctx, h, sup);
  }
  if (hash && launchedBefore !== null && launchedBefore === hashBefore) {
    // Ran the old config, but its taps aren't on `to`: remember the move, so setBridge again clears
    // "restart required" once they are (the rename done after this).
    await Deno.writeTextFile(
      `${dir}/${BRIDGE_PENDING}`,
      JSON.stringify({ launched: launchedBefore, config: hash, to: args.to }) +
        "\n",
    );
    ctx.logger.warning(
      "{name}: {from} -> {to} in its config, but its taps are on {on}; restart it, or rename {from} to {to} and run setBridge again",
      {
        name,
        from: args.from,
        to: args.to,
        on: taps.map((t) => `${t.tap}: ${t.master ?? "no bridge"}`).join(", "),
      },
    );
  }
  return await observe(ctx, h, sup);
}

/**
 * setBridge with nothing to move: a move recorded while the VM's taps weren't
 * on the new bridge counts as applied once they are and nothing else changed
 * (launched.hash and config.hash as the move left them). A stale record goes.
 */
async function settleBridgePending(
  ctx: Ctx,
  dir: string,
  running: boolean,
  masters: (idx: number[]) => Promise<{ tap: string; master: string | null }[]>,
  indexesOn: (bridge: string) => number[],
): Promise<void> {
  const path = `${dir}/${BRIDGE_PENDING}`;
  const text = await readText(path);
  if (text === null) return;
  const p = BridgePendingSchema.safeParse(
    (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })(),
  );
  const launched = await readText(`${dir}/launched.hash`);
  const config = await readText(`${dir}/config.hash`);
  if (!p.success || launched !== p.data.launched || config !== p.data.config) {
    await Deno.remove(path).catch(() => {});
    return;
  }
  if (!running) return;
  // The config the move wrote must still be what the spec makes now (no host.upgrade since).
  const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
  const now = await hashNow(
    vmName(ctx),
    { ...spec, dataDir: ctx.globalArgs.dataDir },
    dir,
  );
  if (now !== config) return;
  const taps = await masters(indexesOn(p.data.to));
  if (
    !bridgeCarries({
      running,
      launchedBefore: launched,
      hashBefore: launched,
      masters: taps.map((t) => t.master),
      to: p.data.to,
    })
  ) return;
  await Deno.writeTextFile(`${dir}/launched.hash`, config + "\n");
  await Deno.remove(path).catch(() => {});
  ctx.logger.info("{name}: its taps are on {to} now; no restart required", {
    name: vmName(ctx),
    to: p.data.to,
  });
}

const ResizeArgs = z.object({
  vcpus: z.number().int().min(1).max(254).nullish().describe(
    "New vCPU count (omit to keep)",
  ),
  memoryMb: z.number().int().min(256).nullish().describe(
    "New memory in MiB (omit to keep)",
  ),
  nested: z.enum(["", "on", "off"]).nullish().describe(
    'Turn nested virtualization "on" or "off" ("" or omit to keep); x86_64, on a host whose KVM has nested on',
  ),
});

/** Merge resize args into the saved spec. Exported for tests. */
export function resizedSpec(
  spec: unknown,
  args: z.infer<typeof ResizeArgs>,
): GlobalArgs {
  const base = GlobalArgsSchema.parse(spec);
  return {
    ...base,
    ...(args.vcpus != null ? { vcpus: args.vcpus } : {}),
    ...(args.memoryMb != null ? { memoryMb: args.memoryMb } : {}),
    ...(args.nested ? { nested: args.nested === "on" } : {}),
  };
}

async function loadSpec(ctx: Ctx): Promise<unknown> {
  const path = `${
    layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx))
  }/${SPEC_FILE}`;
  let text = "";
  try {
    text = await Deno.readTextFile(path);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  try {
    if (text.trim()) return JSON.parse(text);
  } catch {
    ctx.logger.warning(
      "{path} is unreadable; falling back to the definition's arguments",
      { path },
    );
  }
  if (ctx.globalArgs.disks.length) return ctx.globalArgs;
  throw new Error(
    `${path} is missing or unreadable and the definition has no disks; re-run @ehazlett/vm/create-vm (or the workflow that created it) for this VM`,
  );
}

const StartArgs = z.object({
  waitSeconds: z.number().int().min(0).default(60).describe(
    "Wait for the VMM to report Running",
  ),
});
const FlushKeyArg = z.string().meta({ sensitive: true }).nullish().describe(
  "The VM's console private key, used to run `sync` in the guest before a hard stop or reset " +
    '(${{ data.latest("<vm>", "consoleKey").attributes.privateKey }}); without it only the host side is flushed',
);
const StopArgs = z.object({
  force: z.boolean().default(false).describe(
    "Skip ACPI shutdown and stop the process immediately (the guest is synced first)",
  ),
  timeoutSeconds: z.number().int().min(1).optional().describe(
    "Override stopTimeoutSeconds",
  ),
  consoleKey: FlushKeyArg,
});
const RebootArgs = z.object({ consoleKey: FlushKeyArg });
const DeleteArgs = z.object({
  force: z.boolean().default(false).describe(
    "Delete even if the VM is running: stop the VMM at once (no guest shutdown); the disk is deleted next anyway",
  ),
});
const ConsoleArgs = z.object({
  lines: z.number().int().min(1).max(5000).default(200),
});

async function doStart(
  ctx: Ctx,
  args: z.infer<typeof StartArgs>,
): Promise<VmData> {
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
    const ok = await waitFor(
      async () => {
        const s = await sup.status(h);
        if (s.state === "failed" || s.state === "stopped") return true;
        try {
          return (await ch.info()).state === "Running";
        } catch {
          return false;
        }
      },
      args.waitSeconds * 1000,
      ctx.signal,
    );
    if (!ok) {
      ctx.logger.warning("VM did not report Running within {s}s", {
        s: args.waitSeconds,
      });
    }
  }
  const data = await observe(ctx, h, sup);
  if (data.state === "failed" || data.state === "stopped") {
    throw new Error(
      `VM ${data.name} failed to start: ${data.lastError ?? data.state}`,
    );
  }
  return data;
}

// ---- rename ------------------------------------------------------------------

const RenameFromArgs = z.object({
  from: ResourceName.describe(
    "The VM's name until now (its behavior keeps the old data until renameCleanup)",
  ),
  disks: z.array(
    z.object({ from: AbsPath.pipe(NoComma), to: AbsPath.pipe(NoComma) }),
  ).default([]).describe(
    "Disk files that move with the name (the root volume: <from>-root.raw to <to>-root.raw); other disks stay where they are",
  ),
  consoleKey: z.string().meta({ sensitive: true }).nullish().describe(
    'The VM\'s console private key (${{ data.latest("<from>", "consoleKey").attributes.privateKey }}); it carries over to the new name',
  ),
  consoleKeyCreatedAt: z.string().nullish(),
  keys: KeysSchema.nullish().describe(
    'The keys vm keeps in the guest (${{ data.latest("<from>", "keys").attributes }})',
  ),
});

/**
 * The saved spec under the new name: its moved disks' new paths, NIC leases
 * named for it, and the guest's hostname when it was the old name (a custom
 * one stays). Exported for tests.
 */
export function renamedSpec(
  spec: unknown,
  from: string,
  to: string,
  disks: { from: string; to: string }[],
): GlobalArgs {
  const s = GlobalArgsSchema.parse(spec);
  const moved = new Map(disks.map((d) => [d.from, d.to]));
  const { hostname, ...cloudInit } = s.cloudInit;
  return {
    ...s,
    disks: s.disks.map((
      d,
    ) => (moved.has(d.path) ? { ...d, path: moved.get(d.path)! } : d)),
    nics: s.nics.map((n) => ({
      ...n,
      ...(n.name === from ? { name: to } : {}),
      ...(n.vm === from ? { vm: to } : {}),
    })),
    cloudInit: hostname && hostname !== from
      ? { ...cloudInit, hostname }
      : cloudInit,
  };
}

/**
 * On the new name's behavior: take over the stopped VM `from` on this host.
 * Its unit goes, its dir and moved disks are renamed, and its config is
 * written again under the new name (unit, taps, seed: the guest's hostname
 * follows at its next boot). Its identity stays: instance-id (cloud-init
 * sees the same instance), MACs and addresses, console key, SSH host key,
 * durable volumes. Safe to run again after a failure part way.
 */
async function renameFrom(
  ctx: Ctx,
  args: z.infer<typeof RenameFromArgs>,
): Promise<
  { data: VmData; consoleKey: z.infer<typeof ConsoleKeySchema> | null }
> {
  await requireHypervisorHost();
  const to = vmName(ctx);
  const from = args.from;
  if (from === to) throw new Error(`${to} is already its name`);
  const g = ctx.globalArgs;
  const L = layout(g.dataDir);
  const oldDir = L.vmDir(from), dir = L.vmDir(to);
  const { sup } = deps(ctx, g.supervisor);
  const oldHere = await pathExists(oldDir);
  if (oldHere) {
    if (await pathExists(dir)) {
      throw new Error(
        `${dir} already exists on this host; is there a VM named ${to} here?`,
      );
    }
    const st =
      (await sup.status({ kind: g.supervisor, ref: unitName(from) })).state;
    if (st !== "stopped" && st !== "failed" && st !== "absent") {
      throw new Error(`${from} is ${st}; stop it first`);
    }
    if (await pathExists(`${oldDir}/${INCOMING_MARKER}`)) {
      throw new Error(`${from} is part way through a migration into this host`);
    }
  } else if (!(await pathExists(`${dir}/${SPEC_FILE}`))) {
    throw new Error(`there's no VM ${from} on this host`);
  }
  const spec0 = JSON.parse(
    await Deno.readTextFile(`${oldHere ? oldDir : dir}/${SPEC_FILE}`),
  );
  const known = new Set(GlobalArgsSchema.parse(spec0).disks.map((d) => d.path));
  for (const d of args.disks) {
    if (!known.has(d.from) && !known.has(d.to)) {
      throw new Error(`${from} has no disk ${d.from}`);
    }
    const [a, b] = [await pathExists(d.from), await pathExists(d.to)];
    if (a && b) throw new Error(`${d.to} already exists on this host`);
    if (!a && !b) throw new Error(`${d.from} isn't on this host`);
  }
  // Its unit goes first (the VM is down): from here on nothing starts it under the old name.
  if (oldHere) await sup.remove({ kind: g.supervisor, ref: unitName(from) });
  for (const d of args.disks) {
    if (await pathExists(d.from)) await Deno.rename(d.from, d.to);
  }
  if (oldHere) await Deno.rename(oldDir, dir);
  const spec = renamedSpec(spec0, from, to, args.disks);
  const worker = (await specWorker(dir)) ?? g.worker;
  const { data } = await applyConfig({
    ...ctx,
    globalArgs: { ...spec, worker, dataDir: g.dataDir },
  });
  ctx.logger.info("{from} is {to} now: unit {unit}, disks {disks}", {
    from,
    to,
    unit: unitName(to),
    disks: spec.disks.map((d) => d.path).join(", "),
  });
  const pub = await readText(`${dir}/${CONSOLE_PUB}`);
  const consoleKey = pub && args.consoleKey
    ? {
      publicKey: pub,
      fingerprint: (await fingerprintOfLine(pub)) ?? "",
      createdAt: args.consoleKeyCreatedAt ?? new Date().toISOString(),
      privateKey: args.consoleKey,
    }
    : null;
  return { data, consoleKey };
}

// ---- live migration (docs/design/live-migration.md) ------------------------

const OfflineArg = z.boolean().default(false).describe(
  "Move the VM while it's stopped (migrate-vm-offline): its disks only, then it boots on the target. For hosts a running VM can't move between (its CPU features differ).",
);
const MigrateInArgs = z.object({
  offline: OfflineArg,
  export: ExportSchema.describe(
    "migrateExport's record from the source (${{ steps.export.outputs.export }})",
  ),
  worker: z.string().min(1).describe(
    "This host's worker name (the VM's new worker)",
  ),
  endpoint: z.string().nullish().describe(
    "An address of this host the source can reach (a overlay member endpoint; any port is dropped). Without it, this host's address on its route to the source.",
  ),
  // Not `nics`: swamp fills a method argument from the global argument of the same name, so a
  // definition's (possibly stale) `nics` would arrive here as the target's NICs.
  targetNics: z.array(NicSchema).nullish().describe(
    "The VM's NICs here (a lease on this host's local network), replacing the source's; an address that changes is moved in the guest after the move (migrateSetIp). Omit to keep the source's (overlay networks).",
  ),
  volumeSignal: z.object({
    url: z.string().url().describe(
      "The volume provider's endpoint the receiver asks, at the pause, to move the VM's volumes here",
    ),
    ca: z.string().nullish().describe(
      "PEM CA certificate for url (empty or none: the host's)",
    ),
    token: z.string().min(32).meta({ sensitive: true }).describe(
      "This migration's token for url",
    ),
  }).nullish().describe(
    "A VM with durable volumes: how the receiver has their provider move them here inside the pause",
  ),
});
const MigrateCleanupArgs = z.object({
  to: z.string().min(1).describe(
    "Where the VM went (noted here, so a sync queued before the move leaves its record alone)",
  ),
});
const MigrateOutArgs = z.object({
  offline: OfflineArg,
  precopy: z.boolean().default(false).describe(
    "With offline: copy the disks while the VM still runs, so the send after it's stopped carries only what changed since (the VM keeps running here)",
  ),
  address: z.string().regex(/^[A-Za-z0-9.:\[\]-]+:\d+$/).describe(
    "The target's nox-migrate receive (host:port)",
  ),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  token: z.string().regex(/^[0-9a-f]{64}$/).meta({ sensitive: true }),
  downtimeMs: z.number().int().min(50).max(10_000).default(300),
  peerKey: z.string().regex(/^[A-Za-z0-9+/]{42,43}=$/).nullish().describe(
    "The target's WireGuard key on the VM's overlay network: at the pause this host routes the VM's address to it",
  ),
});

/**
 * An overlay bridge's id: `rz-<id>` or `ov-<id>`, the id a short name or
 * `x-<hash>` for a long or dashed one; null for any other link. Exported for tests.
 */
export function overlayId(bridge: string): string | null {
  return /^(?:rz|ov)-(x-[0-9a-z]{7}|[a-z][a-z0-9]{0,10})$/.exec(bridge)?.[1] ??
    null;
}

/** Whether two names are one bridge: equal, or `rz-<id>` and `ov-<id>` (an overlay link mid-rename). Exported for tests. */
export function sameBridge(a: string, b: string): boolean {
  if (a === b) return true;
  const id = overlayId(a);
  return id !== null && id === overlayId(b);
}

/** The VM's overlay NIC (bridge rz-<id> or ov-<id>), its WireGuard link (rzw-/ovw-, the same family) and address, if it has one. Exported for tests. */
export function rhizomeNic(
  nics: { bridge: string; ip?: string | null }[],
): { bridge: string; wg: string; ip: string } | null {
  const n = nics.find((x) => overlayId(x.bridge) !== null && x.ip);
  return n
    ? {
      bridge: n.bridge,
      wg: n.bridge.replace(/^(rz|ov)-/, "$1w-"),
      ip: n.ip!,
    }
    : null;
}

function migrateRecord(ctx: Ctx, m: Migration) {
  return ctx.writeResource("migration", "migration", MigrationSchema.parse(m));
}

/** Disks named by this host's vm-config.json. */
async function configDisks(dir: string): Promise<string[]> {
  try {
    const cfg = JSON.parse(
      await Deno.readTextFile(`${dir}/vm-config.json`),
    ) as { disks?: { path: string }[] };
    return (cfg.disks ?? []).map((d) => d.path).filter(Boolean);
  } catch {
    return [];
  }
}

/** Remove a VM's files from this host: unit, VM dir, and its disks (only ones under the data dir's volumes). */
async function removeHere(
  ctx: Ctx,
  h: SupervisorHandle,
  disks: string[],
): Promise<string[]> {
  const { sup } = deps(ctx, h.kind);
  // Disks live under the data dir's volumes, or the host's storage path's (host.configure).
  const roots = [layout(ctx.globalArgs.dataDir).volumes + "/"];
  try {
    roots.push(
      layout((await readHostConfig(ctx.globalArgs.dataDir)).storageDir)
        .volumes + "/",
    );
  } catch { /* no host config: the data dir only */ }
  const removed: string[] = [];
  await sup.remove(h);
  await Deno.remove(incomingDropInPath(h.ref)).catch(() => {});
  await Deno.remove(incomingDropInPath(h.ref).replace(/\/[^/]+$/, "")).catch(
    () => {},
  ); // only if empty
  // Its durable volumes stay (their own behaviors), but their mappings here go, so their provider
  // can stop or move them. The VM's process is gone: nothing writes through them any more.
  const vmDir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
  for (const v of await readVolumes(vmDir).catch(() => [])) {
    if (v.path.startsWith("/dev/mapper/")) {
      await dmRemove(ctx._runner ?? denoRunner, dmName(v.serial), true);
    }
  }
  await Deno.remove(vmDir, { recursive: true }).catch(() => {});
  for (const d of disks) {
    if (!roots.some((v) => d.startsWith(v)) || d.includes("/../")) {
      ctx.logger.warning("Left {path} alone: not under {vols}", {
        path: d,
        vols: roots.join(" or "),
      });
      continue;
    }
    for (const p of [d, `${d}.partial`]) {
      if (await pathExists(p)) {
        await Deno.remove(p);
        removed.push(p);
      }
    }
  }
  return removed;
}

/** Where this host notes that a VM moved away (so a sync queued before the move can't record it absent here). */
function movedNote(ctx: Ctx): string {
  return `${layout(ctx.globalArgs.dataDir).vms}/.moved/${vmName(ctx)}`;
}

/** The worker the VM moved to, when it left this host and isn't back. */
async function movedAway(ctx: Ctx): Promise<string | null> {
  if (await pathExists(vmDirOf(ctx))) return null;
  try {
    return String(
      (JSON.parse(await Deno.readTextFile(movedNote(ctx))) as { to?: string })
        .to ?? "another host",
    );
  } catch {
    return null;
  }
}

function handleOf(ctx: Ctx, prev: VmData | null): SupervisorHandle {
  return prev?.supervisor ??
    { kind: ctx.globalArgs.supervisor, ref: unitName(vmName(ctx)) };
}

/** Source: what the target needs to build the same VM. Read-only. */
async function migrateExport(ctx: Ctx, offline = false): Promise<Migration> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const st = (await sup.status(h)).state;
  if (offline) {
    // A cold move exports and pre-copies while the VM still runs; it stops just before the final send.
    if (st === "starting" || st === "stopping") {
      throw new Error(
        `VM ${vmName(ctx)} is ${st} here; try again once it's settled`,
      );
    }
  } else if (st !== "running") {
    throw new Error(
      `VM ${vmName(ctx)} isn't running here; only a running VM moves live`,
    );
  }
  const dir = vmDirOf(ctx);
  const vols = await readVolumes(dir);
  const runner0 = ctx._runner ?? denoRunner;
  const volumes = [];
  for (const v of vols) {
    if (!v.path.startsWith("/dev/mapper/")) {
      throw new Error(
        `volume ${v.name} was attached before volumes moved with their VMs; detach and attach it again first`,
      );
    }
    volumes.push({
      name: v.name,
      serial: v.serial,
      sectors: await sectorsOf(runner0, v.path),
    });
  }
  const spec = JSON.parse(
    await Deno.readTextFile(`${dir}/${SPEC_FILE}`),
  ) as Record<string, unknown>;
  const cfg = JSON.parse(await Deno.readTextFile(`${dir}/vm-config.json`)) as {
    chVersion?: string | null;
    firmwareTag?: string | null;
  };
  const disks = [];
  for (const path of await configDisks(dir)) {
    const st = await Deno.stat(path);
    disks.push({
      path,
      sizeBytes: st.size,
      allocatedBytes: (st.blocks ?? 0) * 512,
    });
  }
  const source = (await specWorker(dir)) ?? ctx.globalArgs.worker ??
    Deno.hostname();
  const runner = ctx._runner ?? denoRunner;
  let guestCaps: string[] = [];
  // A cold move exports while the VM still runs, so it asks too (a new address there is set after it boots).
  if (st === "running" && await pathExists(`${dir}/vsock.sock`)) {
    guestCaps = await agentRequest(`${dir}/vsock.sock`, { op: "hello" }, 5_000)
      .then((h) => h.caps ?? []).catch(() => []);
  }
  const route = (await runner.run("ip", ["-4", "route", "get", "1.1.1.1"], {
    allowFailure: true,
  })).stdout;
  const sourceAddress = /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(route)?.[1] ?? null;
  const exp: Export = {
    source,
    spec,
    instanceId: (await readText(`${dir}/instance-id`)) ?? "",
    vmId: await ensureVmId(dir, vmName(ctx)),
    consolePub: await readText(`${dir}/${CONSOLE_PUB}`),
    knownHosts: await readText(`${dir}/known_hosts`),
    chVersion: cfg.chVersion ?? null,
    firmwareTag: cfg.firmwareTag ?? null,
    disks,
    guestCaps,
    sourceAddress,
    volumes,
  };
  if (!exp.instanceId) throw new Error(`${dir}/instance-id is missing`);
  if (!exp.chVersion || !exp.firmwareTag) {
    throw new Error(
      "VMs with an override cloud-hypervisor binary or firmware can't move",
    );
  }
  if (offline && volumes.length) {
    throw new Error(
      `${vmName(ctx)} has volumes attached (${
        volumes.map((v) => v.name).join(", ")
      }); moving it while stopped doesn't carry them yet, so detach them first`,
    );
  }
  return { ...emptyMigration("exported"), source, export: exp };
}

/**
 * The VM's spec on the migration target, from the source's export: this host's worker, data dir
 * and disk paths, and the target's NICs when a workflow passes them (a lease on this host's local
 * network), else the source's. Returns the addresses the guest's nox-agent moves after; refuses a
 * MAC change, and an address change the guest's agent can't make. Exported for tests.
 */
export function incomingSpec(
  name: string,
  exp: Pick<Export, "spec" | "disks" | "guestCaps">,
  opts: {
    worker: string;
    dataDir: string;
    volDir: string;
    targetNics?: z.infer<typeof NicSchema>[] | null;
  },
): {
  spec: GlobalArgs;
  moves: { old: string; new: string; prefix: number; gateway: string }[];
} {
  const diskTo = new Map(
    exp.disks.map((d) => [d.path, targetDiskPath(d.path, opts.volDir)]),
  );
  const moved = (p: string) => diskTo.get(p) ?? p;
  const spec0 = GlobalArgsSchema.parse({
    ...exp.spec,
    worker: opts.worker,
    dataDir: opts.dataDir,
    ...(opts.targetNics?.length ? { nics: opts.targetNics } : {}),
  });
  const spec = {
    ...spec0,
    disks: spec0.disks.map((d) => ({ ...d, path: moved(d.path) })),
  };
  // Addresses that change on the way (a lease on this host's local network): the guest's nox-agent moves them after.
  const before = GlobalArgsSchema.parse(exp.spec).nics;
  const moves = spec.nics.flatMap((n, i) => {
    const old = before[i]?.ip;
    if (before[i] && before[i].mac !== n.mac) {
      throw new Error(
        `NIC ${i}'s MAC would change (${
          before[i].mac
        } -> ${n.mac}); a running VM can't change it`,
      );
    }
    return old && n.ip && old !== n.ip
      ? [{ old, new: n.ip, prefix: n.prefix ?? 24, gateway: n.gateway ?? "" }]
      : [];
  });
  if (moves.length && !exp.guestCaps.includes("setip")) {
    throw new Error(
      `${name} would get a new address here (${
        moves.map((m) => `${m.old} -> ${m.new}`).join(", ")
      }), but its nox-agent can't change it yet (the update applies at the guest's next reboot). Reboot it first, or move it to a host where its address is free.`,
    );
  }
  return { spec, moves };
}

/**
 * Target: build the VM here from the source's export, start its
 * cloud-hypervisor empty (waiting for the migration) and nox-migrate receive.
 */
async function migrateIn(
  ctx: Ctx,
  args: z.infer<typeof MigrateInArgs>,
): Promise<Migration> {
  await requireHypervisorHost();
  const name = vmName(ctx);
  const exp = args.export;
  const runner = ctx._runner ?? denoRunner;
  const g0 = ctx.globalArgs;
  const dir = layout(g0.dataDir).vmDir(name);
  const h = handleOf(ctx, null);
  const { sup } = deps(ctx, h.kind);
  if (exp.source === args.worker) {
    throw new Error(`${name} already runs on ${args.worker}`);
  }
  const here = await sup.status(h);
  if (here.state === "running" || here.state === "starting") {
    throw new Error(`${unitName(name)} is already ${here.state} on this host`);
  }
  const host = await readHostConfig(g0.dataDir);
  const off = args.offline;
  if (off && exp.volumes.length) {
    throw new Error(
      `${name} has volumes; moving it while stopped doesn't carry them yet`,
    );
  }
  // Moving while stopped, it boots here on this host's own cloud-hypervisor and firmware.
  if (
    !off &&
    (host.cloudHypervisorVersion !== exp.chVersion ||
      host.firmwareTag !== exp.firmwareTag)
  ) {
    throw new Error(
      `the VM runs cloud-hypervisor ${exp.chVersion} with firmware ${exp.firmwareTag}; this host has ${host.cloudHypervisorVersion} and ${host.firmwareTag} selected. Upgrade the hosts to the same versions first.`,
    );
  }
  const ch = chPaths(off ? host.cloudHypervisorVersion : exp.chVersion!);
  for (const p of off ? [MIGRATE_BIN] : [ch.vmm, ch.remote, MIGRATE_BIN]) {
    if (!(await pathExists(p))) throw new Error(`${p} not found on this host`);
  }
  // Disks go under this host's storage path (hosts keep theirs at different paths): the source's
  // stream and config name them by its paths, which nox-migrate receive maps to these.
  const volDir = layout(host.storageDir).volumes;
  const diskTo = new Map(
    exp.disks.map((d) => [d.path, targetDiskPath(d.path, volDir)]),
  );
  const moved = (p: string) => diskTo.get(p) ?? p;
  const { spec, moves } = incomingSpec(name, exp, {
    worker: args.worker,
    dataDir: g0.dataDir,
    volDir,
    targetNics: args.targetNics,
  });
  if (spec.nested) {
    const why = nestedRefusal(hostArch(), await nestedKvm(runner));
    if (why) {
      throw new Error(`${name} has nested virtualization on, but ${why}`);
    }
  }
  for (const n of spec.nics) {
    if (
      (await runner.run("ip", ["link", "show", "dev", n.bridge], {
        allowFailure: true,
      })).code !== 0
    ) {
      throw new Error(
        `bridge ${n.bridge} doesn't exist here; join this host to the VM's network first`,
      );
    }
  }
  const recvHelp = await runner.run(MIGRATE_BIN, ["receive", "-h"], {
    allowFailure: true,
  });
  if (
    exp.disks.some((d) => moved(d.path) !== d.path) &&
    !`${recvHelp.stdout}${recvHelp.stderr}`.includes("SRC=DST")
  ) {
    throw new Error(
      `this host keeps disks under ${volDir}, not where ${exp.source} does, and its nox-migrate can't take them there; upgrade the host's helpers first (host upgrade)`,
    );
  }
  if (off && !`${recvHelp.stdout}${recvHelp.stderr}`.includes("-offline")) {
    throw new Error(
      "this host's nox-migrate can't move a stopped VM; upgrade the host's helpers first (host upgrade)",
    );
  }
  const need = exp.disks.reduce((a, d) => a + d.allocatedBytes, 0) + 1024 ** 3;
  await Deno.mkdir(volDir, { recursive: true });
  const avail = Number(
    (await runner.run("df", ["-B1", "--output=avail", volDir])).stdout.trim()
      .split("\n").pop(),
  );
  if (avail < need) {
    throw new Error(
      `needs ${
        (need / 1024 ** 3).toFixed(1)
      } GiB free for the disks; this host has ${
        (avail / 1024 ** 3).toFixed(1)
      } GiB`,
    );
  }

  await Deno.remove(movedNote(ctx)).catch(() => {});
  // The VM's identity, as on the source: same instance-id (cloud-init sees the same instance), console key, host key.
  await Deno.mkdir(`${dir}/${MIGRATE_DIR}`, { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(`${dir}/${INCOMING_MARKER}`, `${exp.source}\n`);
  // Its ID too (a source from before IDs sends none: the VM gets one here). The source's wins
  // over one made here by an earlier, failed attempt.
  if (exp.vmId) {
    await Deno.writeTextFile(`${dir}/${VM_ID_FILE}.in`, exp.vmId + "\n");
    await Deno.rename(`${dir}/${VM_ID_FILE}.in`, `${dir}/${VM_ID_FILE}`);
  }
  await Deno.writeTextFile(
    `${dir}/${MIGRATE_DIR}/moves.json`,
    JSON.stringify(moves),
  );
  await Deno.remove(`${dir}/${SPEC_FILE}`).catch(() => {});
  await Deno.writeTextFile(`${dir}/instance-id`, exp.instanceId + "\n");
  if (exp.consolePub) {
    await writeIfChanged(`${dir}/${CONSOLE_PUB}`, exp.consolePub + "\n", 0o644);
  }
  if (exp.knownHosts) {
    await writeIfChanged(`${dir}/known_hosts`, exp.knownHosts + "\n", 0o644);
  }
  // Disks start as empty sparse files of the right size; the migration fills them.
  // A VM that moved away from here before may have left its disk behind (older cleanups only
  // looked under the data dir): with this host's "moved away" note, it's stale, not in use.
  const leftHere = await movedAway(ctx);
  for (const d0 of exp.disks) {
    const d = { ...d0, path: moved(d0.path) };
    if ((await pathExists(d.path)) && leftHere) {
      ctx.logger.warning(
        "Replacing {path}: left behind when {name} moved to {to}",
        { path: d.path, name, to: leftHere },
      );
      await Deno.remove(d.path);
      await Deno.remove(`${d.path}.partial`).catch(() => {});
    }
    if (await pathExists(d.path)) {
      throw new Error(`${d.path} already exists on this host`);
    }
    const f = await Deno.open(d.path, {
      write: true,
      createNew: true,
      mode: 0o600,
    });
    await f.truncate(d.sizeBytes);
    f.close();
  }
  // Durable volumes: a stand-in mapping each (it reads zeros while nothing runs here) for the incoming
  // cloud-hypervisor to open; at the pause the receiver has their provider move them here and maps them in.
  if (exp.volumes.length) {
    if (!(await haveDmsetup(runner))) {
      throw new Error(
        "dmsetup isn't on this host; install it (the dmsetup package) to move a VM with volumes here",
      );
    }
    if (!args.volumeSignal) {
      throw new Error(
        `${name} has volumes; moving it needs volumeSignal (their provider moves them inside the pause)`,
      );
    }
    const help = await runner.run(MIGRATE_BIN, ["receive", "-h"], {
      allowFailure: true,
    });
    if (!`${help.stdout}${help.stderr}`.includes("signal-url")) {
      throw new Error(
        "this host's nox-migrate can't move volumes; upgrade the host's helpers first (host upgrade)",
      );
    }
    for (const v of exp.volumes) {
      const n = dmName(v.serial);
      if (await dmExists(runner, n)) {
        if ((await dmOpenCount(runner, n)) > 0) {
          throw new Error(`${n} is in use on this host`);
        }
        await dmRemove(runner, n);
      }
      await dmCreateZero(runner, n, v.sectors);
    }
    await writeVolumes(
      dir,
      exp.volumes.map((v) => ({
        name: v.name,
        path: dmPath(v.serial),
        serial: v.serial,
        device: null,
      })),
    );
  }
  await applyConfig({ ...ctx, globalArgs: spec });
  // Not at boot until it's finished here: a reboot mid-migration mustn't start a half-copied VM.
  await sup.setAutostart(h, false);
  if (!off) {
    await Deno.mkdir(incomingDropInPath(h.ref).replace(/\/[^/]+$/, ""), {
      recursive: true,
    });
    await Deno.writeTextFile(
      incomingDropInPath(h.ref),
      renderIncomingDropIn(ch.vmm, dir),
    );
    await runner.run("systemctl", ["daemon-reload"]);
    await sup.start(h);
    const api = ctx._ch ?? new ChClient(`${dir}/api.sock`);
    if (!(await waitFor(() => api.ping(), 15_000, ctx.signal))) {
      throw new Error("the incoming cloud-hypervisor didn't come up");
    }
  }

  const token = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const tokenFile = `${dir}/${MIGRATE_DIR}/token`;
  const ready = `${dir}/${MIGRATE_DIR}/ready.json`;
  await Deno.writeTextFile(tokenFile, token + "\n", { mode: 0o600 });
  await Deno.remove(ready).catch(() => {});
  const sig = exp.volumes.length ? args.volumeSignal! : null;
  if (sig) {
    await Deno.writeTextFile(
      `${dir}/${MIGRATE_DIR}/signal-token`,
      sig.token + "\n",
      { mode: 0o600 },
    );
    if (sig.ca) {
      await Deno.writeTextFile(`${dir}/${MIGRATE_DIR}/signal-ca.pem`, sig.ca, {
        mode: 0o600,
      });
    }
  }
  const port = pickPort(
    (await runner.run("ss", ["-Hltn"], { allowFailure: true })).stdout,
  );
  const unit = `nox-migrate-in-${name}`;
  await runner.run("systemctl", ["stop", unit], { allowFailure: true });
  await runner.run("systemctl", ["reset-failed", unit], { allowFailure: true });
  await runner.run("systemd-run", [
    "--unit",
    unit,
    "--collect",
    "-p",
    "RuntimeMaxSec=3600",
    "--",
    MIGRATE_BIN,
    "receive",
    "-listen",
    `0.0.0.0:${port}`,
    "-token-file",
    tokenFile,
    "-ready-file",
    ready,
    ...(off
      ? ["-offline"]
      : ["-api", `${dir}/api.sock`, "-ch-remote", ch.remote]),
    ...exp.disks.flatMap((
      d,
    ) => [
      "-disk",
      moved(d.path) === d.path ? d.path : `${d.path}=${moved(d.path)}`,
    ]),
    ...exp.volumes.flatMap((
      v,
    ) => ["-move-dm", `${v.name}=${dmName(v.serial)}`]),
    ...(sig
      ? [
        "-signal-url",
        sig.url,
        "-signal-token-file",
        `${dir}/${MIGRATE_DIR}/signal-token`,
        ...(sig.ca
          ? ["-signal-ca-file", `${dir}/${MIGRATE_DIR}/signal-ca.pem`]
          : []),
      ]
      : []),
    ...(() => {
      // Moving while stopped, the network's members route it here once it's placed (place, apply).
      const rz = off ? null : rhizomeNic(spec.nics);
      return rz ? ["-route-dev", rz.bridge, "-route-ip", rz.ip] : [];
    })(),
  ]);
  let info: { fingerprint: string; port: string } | null = null;
  await waitFor(
    async () => {
      try {
        info = JSON.parse(await Deno.readTextFile(ready));
        return true;
      } catch {
        return false;
      }
    },
    10_000,
    ctx.signal,
  );
  if (!info) {
    throw new Error(
      `nox-migrate receive didn't start (see journalctl -u ${unit})`,
    );
  }
  const i = info as { fingerprint: string; port: string };
  ctx.logger.info(
    "{name}: waiting for the migration from {src} on port {port}",
    { name, src: exp.source, port: i.port },
  );
  return {
    ...emptyMigration("incoming"),
    source: exp.source,
    target: args.worker,
    address: `${await ownAddress(
      runner,
      args.endpoint,
      exp.sourceAddress,
    )}:${i.port}`,
    fingerprint: i.fingerprint,
    token,
  };
}

/** Target, after migrateFinish: move the guest's addresses that changed on the way (nox-agent setip). */
async function migrateSetIp(ctx: Ctx): Promise<string[]> {
  await requireHypervisorHost();
  const dir = vmDirOf(ctx);
  let moves: { old: string; new: string; prefix: number; gateway: string }[] =
    [];
  try {
    moves = JSON.parse(
      await Deno.readTextFile(`${dir}/${MIGRATE_DIR}/moves.json`),
    );
  } catch { /* none recorded: nothing changed */ }
  const done: string[] = [];
  // After a cold move the guest has just booted here: wait for its nox-agent to answer first.
  if (moves.length) {
    const up = await waitFor(
      () =>
        agentRequest(`${dir}/vsock.sock`, { op: "hello" }, 5_000).then(
          () => true,
          () => false,
        ),
      180_000,
      ctx.signal,
    );
    if (!up) {
      throw new Error(
        `moved, but its nox-agent didn't answer, so the guest is still on ${
          moves.map((m) => m.old).join(", ")
        } (its lease here is ${moves.map((m) => m.new).join(", ")})`,
      );
    }
  }
  for (const m of moves) {
    const r = await agentSetIp(`${dir}/vsock.sock`, m);
    if (!r.ok) {
      throw new Error(
        `moved, but the guest didn't take its new address ${m.new} (still ${m.old}): ${
          r.error ?? "no answer"
        }`,
      );
    }
    done.push(`${m.old} -> ${m.new}`);
  }
  await Deno.remove(`${dir}/${MIGRATE_DIR}`, { recursive: true }).catch(
    () => {},
  );
  return done;
}

/** Source: move the running VM to the target (nox-migrate send); returns once it runs there. */
async function migrateOut(
  ctx: Ctx,
  args: z.infer<typeof MigrateOutArgs>,
): Promise<Migration> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup } = deps(ctx, h.kind);
  const runner = ctx._runner ?? denoRunner;
  const dir = vmDirOf(ctx);
  const off = args.offline;
  const pre = off && args.precopy;
  const st = (await sup.status(h)).state;
  if (
    pre
      ? st === "starting" || st === "stopping"
      : off
      ? st === "running" || st === "starting" || st === "stopping"
      : st !== "running"
  ) {
    throw new Error(
      off
        ? `VM ${vmName(ctx)} is ${st} here; stop it first`
        : `VM ${vmName(ctx)} isn't running here`,
    );
  }
  const cfg = JSON.parse(await Deno.readTextFile(`${dir}/vm-config.json`)) as {
    chVersion: string;
    memoryMb?: number;
    nics?: { bridge: string; ip?: string | null }[];
  };
  const rz = args.peerKey ? rhizomeNic(cfg.nics ?? []) : null;
  const disks = await configDisks(dir);
  // Durable volumes: at the pause this host lets go of each one's device, so it can move to the target.
  const vols = await readVolumes(dir);
  for (const v of vols) {
    if (!v.device) {
      throw new Error(`volume ${v.name} has no device here; is it attached?`);
    }
  }
  if (off && vols.length) {
    throw new Error(
      `${
        vmName(ctx)
      } has volumes; moving it while stopped doesn't carry them yet`,
    );
  }
  // Free blocks the guest discards become holes here, so the copy skips them (best effort).
  const sendHelp = off
    ? (await runner.run(MIGRATE_BIN, ["send", "-h"], { allowFailure: true }))
    : null;
  const canPrecopy = !!sendHelp &&
    `${sendHelp.stdout}${sendHelp.stderr}`.includes("-precopy");
  if (pre && !canPrecopy) {
    ctx.logger.info(
      "This host's nox-migrate can't copy while the VM runs; its disks copy once it's stopped (upgrade the host's helpers to shorten that)",
    );
    return {
      ...emptyMigration("precopied"),
      address: args.address,
      result: { skipped: true },
    };
  }
  if (
    (!off || (pre && st === "running")) && await pathExists(`${dir}/vsock.sock`)
  ) {
    ctx.logger.info("Trimming free space in the guest");
    try {
      const t = await agentRun(`${dir}/vsock.sock`, "trim", 120_000);
      if (t.ok) {
        ctx.logger.info("Trimmed: {out}", {
          out: (t.output ?? "").split("\n").slice(-3).join("; ") || "done",
        });
      } else {ctx.logger.info(
          "The guest didn't trim ({why}); copying as it is",
          { why: t.error ?? "no answer" },
        );}
    } catch (err) {
      ctx.logger.info("The guest didn't trim ({why}); copying as it is", {
        why: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await Deno.mkdir(`${dir}/${MIGRATE_DIR}`, { recursive: true, mode: 0o700 });
  const tokenFile = `${dir}/${MIGRATE_DIR}/token-out`;
  await Deno.writeTextFile(tokenFile, args.token + "\n", { mode: 0o600 });
  try {
    const argv = off
      ? [
        "send",
        "-offline",
        "-to",
        args.address,
        "-fingerprint",
        args.fingerprint,
        "-token-file",
        tokenFile,
        "-api",
        `${dir}/api.sock`,
        ...(canPrecopy ? ["-state", `${dir}/${PRECOPY_STATE}`] : []),
        ...(pre ? ["-precopy"] : []),
        ...disks.flatMap((d) => ["-disk", d]),
      ]
      : [
        "send",
        "-to",
        args.address,
        "-fingerprint",
        args.fingerprint,
        "-token-file",
        tokenFile,
        "-api",
        `${dir}/api.sock`,
        "-ch-remote",
        chPaths(cfg.chVersion).remote,
        "-downtime-ms",
        String(args.downtimeMs),
        "-memory-bytes",
        String((cfg.memoryMb ?? 0) * 1024 * 1024),
        ...(rz
          ? [
            "-switch-dev",
            rz.bridge,
            "-switch-wg",
            rz.wg,
            "-switch-ip",
            rz.ip,
            "-switch-peer",
            args.peerKey!,
          ]
          : []),
        ...disks.flatMap((d) => ["-disk", d]),
        ...vols.flatMap((
          v,
        ) => ["-release-dm", `${dmName(v.serial)}=${v.device}`]),
      ];
    // Stream progress into the run's log as it happens (the UI shows it); tests use the runner.
    const r = ctx._runner
      ? await runner.run(MIGRATE_BIN, argv, {
        allowFailure: true,
        signal: ctx.signal,
      })
      : await streamed(ctx, MIGRATE_BIN, argv);
    const out = sendOutcome(r.stdout);
    if (r.code !== 0 || !out.done) {
      throw new Error(
        `${
          pre
            ? "copying the disks failed (the VM keeps running here)"
            : off
            ? "move failed (the VM stays here, stopped)"
            : "migration failed (the VM keeps running here)"
        }: ${out.error ?? (r.stderr || r.stdout).trim().slice(-1500)}`,
      );
    }
    if (pre) {
      ctx.logger.info("{name}'s disks copied to {to} while it runs, in {s}s", {
        name: vmName(ctx),
        to: args.address,
        s: Math.round(Number(out.done.elapsedMs ?? 0) / 1000),
      });
      return {
        ...emptyMigration("precopied"),
        address: args.address,
        result: out.done,
      };
    }
    if (off) {
      ctx.logger.info("{name}'s disks moved to {to}: {s} s while stopped", {
        name: vmName(ctx),
        to: args.address,
        s: (Number(out.done.pausedMs ?? 0) / 1000).toFixed(1),
      });
      return {
        ...emptyMigration("sent"),
        address: args.address,
        result: out.done,
      };
    }
    ctx.logger.info(
      "{name} moved to {to}: paused {p} ms ({hold} ms of it for the disks)",
      {
        name: vmName(ctx),
        to: args.address,
        p: out.done.pausedMs,
        hold: out.done.holdMs,
      },
    );
    return {
      ...emptyMigration("sent"),
      address: args.address,
      result: out.done,
    };
  } finally {
    await Deno.remove(`${dir}/${MIGRATE_DIR}`, { recursive: true }).catch(
      () => {},
    );
  }
}

/** Target: the VM runs here now; drop the incoming override and record it. */
async function migrateFinish(ctx: Ctx, offline = false): Promise<VmData> {
  await requireHypervisorHost();
  const name = vmName(ctx);
  const runner = ctx._runner ?? denoRunner;
  const dir = vmDirOf(ctx);
  const prev = (await ctx.readResource("vm")) as VmData | null;
  const h = handleOf(ctx, prev);
  const { sup } = deps(ctx, h.kind);
  if (!(await pathExists(`${dir}/${INCOMING_MARKER}`))) {
    throw new Error(
      `no migration into this host is waiting to finish for ${name}`,
    );
  }
  const api = ctx._ch ?? new ChClient(`${dir}/api.sock`);
  if (offline) {
    // Its disks are here: boot it (as start does) on this host's cloud-hypervisor.
    await runner.run("systemctl", ["stop", `nox-migrate-in-${name}`], {
      allowFailure: true,
    });
    if ((await sup.status(h)).state !== "running") {
      await sup.start(h);
      const hash = await readText(`${dir}/config.hash`);
      if (hash) await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
    }
  }
  const running = await waitFor(
    async () => {
      try {
        return (await api.info()).state === "Running";
      } catch {
        return false;
      }
    },
    offline ? 60_000 : 30_000,
    ctx.signal,
  );
  if (!running) {
    if (offline) await sup.kill(h).catch(() => {}); // so abort can undo it, and it starts again on the source
    throw new Error(
      `${name} isn't running here after the ${offline ? "move" : "migration"}`,
    );
  }
  await runner.run("systemctl", ["stop", `nox-migrate-in-${name}`], {
    allowFailure: true,
  });
  await Deno.remove(incomingDropInPath(h.ref)).catch(() => {});
  await Deno.remove(incomingDropInPath(h.ref).replace(/\/[^/]+$/, "")).catch(
    () => {},
  ); // only if empty
  await runner.run("systemctl", ["daemon-reload"]);
  // The running process launched this config (the drop-in only swapped how it started).
  const hash = await readText(`${dir}/config.hash`);
  if (hash) await Deno.writeTextFile(`${dir}/launched.hash`, hash + "\n");
  const spec = GlobalArgsSchema.parse(
    JSON.parse(await Deno.readTextFile(`${dir}/${SPEC_FILE}`)),
  );
  await sup.setAutostart(h, spec.autostart);
  // Keep .migrate/moves.json for migrateSetIp; the rest of it goes.
  for (const f of ["token", "ready.json", "signal-token", "signal-ca.pem"]) {
    await Deno.remove(`${dir}/${MIGRATE_DIR}/${f}`).catch(() => {});
  }
  await Deno.remove(`${dir}/${INCOMING_MARKER}`);
  const data = await observe({ ...ctx, globalArgs: spec }, h, sup);
  ctx.logger.info("{name} now runs on {worker}", { name, worker: data.worker });
  return data;
}

/** The guest's vsock CID. Hybrid vsock is per-VM (a unix socket), so every VM can use the same one. */
const GUEST_CID = 3;

/** How often to press the ACPI power button again while a guest hasn't reacted. */
const ACPI_REPRESS_MS = 8_000;

/**
 * Stop the VM. A guest that powers off on ACPI shuts down cleanly (it syncs
 * itself). Before any hard stop, timed out or forced, the guest is asked to
 * `sync` over SSH so its dirty pages reach the disk; after the VMM is gone
 * the disk files are flushed on the host. `discard` (delete) skips the syncs.
 */
async function doStop(
  ctx: Ctx,
  args: z.infer<typeof StopArgs>,
  discard = false,
): Promise<VmData> {
  await requireHypervisorHost();
  const h = await requireHandle(ctx);
  const { sup, runner } = deps(ctx, h.kind);
  const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
  const ch = ctx._ch ?? new ChClient(`${dir}/api.sock`);
  const timeout = (args.timeoutSeconds ?? ctx.globalArgs.stopTimeoutSeconds) *
    1000;
  const isDown = async () => {
    const s = (await sup.status(h)).state;
    return s !== "running" && s !== "stopping" && s !== "starting";
  };
  if (!(await isDown())) {
    if (!args.force) {
      // A guest still booting has no ACPI handler yet (Alpine's acpid starts late) and drops the
      // press, so press again every few seconds until it goes down or the timeout passes.
      let pressed = 0;
      let lastPress = 0;
      const press = async () => {
        try {
          await ch.powerButton();
          pressed++;
        } catch (err) {
          if (!pressed) {
            ctx.logger.warning("ACPI shutdown failed: {err}", {
              err: String(err),
            });
          }
        }
        lastPress = Date.now();
      };
      await press();
      ctx.logger.info("Sent ACPI power button; waiting up to {s}s", {
        s: timeout / 1000,
      });
      const down = await waitFor(
        async () => {
          if (await isDown()) return true;
          if (Date.now() - lastPress >= ACPI_REPRESS_MS) await press();
          return false;
        },
        timeout,
        ctx.signal,
      );
      if (down) {
        ctx.logger.info("Guest powered off");
      } else {
        ctx.logger.warning("Guest did not power off in time; stopping the VMM");
      }
    }
    if (!(await isDown())) {
      if (!discard) await guestSync(ctx, args.consoleKey);
      await sup.kill(h);
    }
  }
  if (!discard) await hostFlush(ctx, runner, dir);
  await Deno.remove(`${dir}/launched.hash`).catch(() => {});
  return await observe(ctx, h, sup);
}

/** Run `sync` in the guest over SSH (best effort, bounded); true when it ran. */
async function guestSync(
  ctx: Ctx,
  consoleKey: string | null | undefined,
  before = "the hard stop",
): Promise<boolean> {
  const name = vmName(ctx);
  // nox-agent first: it needs neither the guest's network nor the console key.
  const sock = `${vmDirOf(ctx)}/vsock.sock`;
  if (await pathExists(sock)) {
    try {
      const r = await agentRun(sock, "sync", 20_000);
      if (r.ok) {
        ctx.logger.info(
          "Synced {vm}'s guest filesystems before {before} (nox-agent)",
          { vm: name, before },
        );
        return true;
      }
    } catch { /* not running in this guest: try SSH */ }
  }
  if (!consoleKey) {
    ctx.logger.warning(
      "No console key given: can't sync {vm}'s guest before {before}",
      { vm: name, before },
    );
    return false;
  }
  const dir = vmDirOf(ctx);
  const ip = await guestIp(dir);
  if (!ip) {
    ctx.logger.warning(
      "{vm} has no IP on record: can't sync the guest before {before}",
      { vm: name, before },
    );
    return false;
  }
  const runner = ctx._runner ?? denoRunner;
  const signal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(ctx.signal ? [ctx.signal] : []),
  ]);
  const known = (await ctx.readResource("keys").catch(() => null)) as {
    loginUser?: string | null;
  } | null;
  const users = [known?.loginUser ?? ctx.globalArgs.loginUser].filter((
    u,
  ): u is string => !!u);
  try {
    await withAgent(runner, consoleKey, async (sock) => {
      const knownHosts = `${dir}/known_hosts`;
      for (const user of users.length ? users : LOGIN_CANDIDATES) {
        try {
          await guestRun(
            runner,
            sock,
            { ip, user, knownHosts },
            "sync",
            undefined,
            signal,
          );
          return;
        } catch (e) {
          if (!isAuthFailure(e) || users.length) throw e;
        }
      }
      throw new Error("the console key is not accepted");
    });
    ctx.logger.info("Synced {vm}'s guest filesystems before {before}", {
      vm: name,
      before,
    });
    return true;
  } catch (err) {
    ctx.logger.warning("Couldn't sync {vm}'s guest before {before}: {err}", {
      vm: name,
      before,
      err: signal.aborted
        ? "timed out"
        : String((err as Error).message ?? err).slice(0, 300),
    });
    return false;
  }
}

/** fsync the VM's disk files on the host. */
async function hostFlush(ctx: Ctx, runner: Runner, dir: string): Promise<void> {
  let disks: string[] = [];
  try {
    const cfg = JSON.parse(
      await Deno.readTextFile(`${dir}/vm-config.json`),
    ) as { disks?: { path: string }[] };
    disks = (cfg.disks ?? []).map((d) => d.path).filter(Boolean);
  } catch { /* no config */ }
  const r = await runner.run("sync", disks.length ? disks : [], {
    allowFailure: true,
  });
  if (r.code === 0) {
    ctx.logger.info("Flushed {n} disk file(s) on the host", {
      n: disks.length,
    });
  } else {ctx.logger.warning("Host flush failed: {err}", {
      err: r.stderr.trim().slice(0, 200),
    });}
}

const ConsoleKeyArg = z.string().min(1).meta({ sensitive: true }).describe(
  'The VM\'s console private key: ${{ data.latest("<vm>", "consoleKey").attributes.privateKey }}',
);
const AddKeyArgs = z.object({
  label: z.string().regex(
    LABEL_RE,
    "label: letters, digits and . _ @ + - (max 64)",
  ),
  publicKey: z.string(),
  addedBy: z.string().max(128).nullish(),
  consoleKey: ConsoleKeyArg,
});
const RemoveKeyArgs = z.object({
  key: z.string().min(1).describe(
    "Label or SHA256 fingerprint of the key to remove",
  ),
  consoleKey: ConsoleKeyArg,
});
const SyncKeysArgs = z.object({
  consoleKey: ConsoleKeyArg,
  maxAgeMinutes: z.number().int().min(0).default(60).describe(
    "Skip a running VM whose keys are applied and were checked this recently (0 = always check)",
  ),
});

function vmDirOf(ctx: Ctx): string {
  return layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
}

/** The keys record, made from the create-time keys when the VM has none yet. */
async function loadKeys(ctx: Ctx): Promise<KeysData> {
  const prev = KeysSchema.safeParse(await ctx.readResource("keys"));
  return prev.success ? prev.data : await createKeys(ctx);
}

/** The keys record of a VM that has none: its create-time keys. */
async function createKeys(ctx: Ctx): Promise<KeysData> {
  const dir = vmDirOf(ctx);
  let spec: Partial<GlobalArgs> = ctx.globalArgs;
  try {
    spec = JSON.parse(await Deno.readTextFile(`${dir}/${SPEC_FILE}`));
  } catch { /* fall back to the definition */ }
  const consolePub = await readText(`${dir}/${CONSOLE_PUB}`);
  const keys = await initialKeys(
    spec.cloudInit?.sshAuthorizedKeys ?? [],
    consolePub,
    new Date().toISOString(),
  );
  return {
    keys,
    loginUser: spec.loginUser ?? null,
    status: "pending",
    desiredHash: await keysHash(consolePub ?? "", keys),
    appliedHash: null,
    appliedAt: null,
    checkedAt: null,
    driftFixedAt: null,
    unmanagedKeys: 0,
    lastError: null,
  };
}

/** Why the guest can't be reached right now, or null when it can. */
async function unreachable(ctx: Ctx): Promise<string | null> {
  const prev = (await ctx.readResource("vm")) as VmData | null;
  if (!prev) return "VM has not been created";
  const { sup } = deps(ctx, prev.supervisor.kind);
  const ps = await sup.status(prev.supervisor);
  return ps.state === "running" ? null : `VM is ${ps.state}`;
}

async function guestIp(dir: string): Promise<string | null> {
  try {
    const cfg = JSON.parse(
      await Deno.readTextFile(`${dir}/vm-config.json`),
    ) as { nics?: { ip: string | null }[] };
    return cfg.nics?.find((n) => n.ip)?.ip ?? null;
  } catch {
    return null;
  }
}

/**
 * Bring the guest's managed section in line with `k` (the VM must be running).
 * Never throws for guest-side problems: they come back as status "error".
 */
async function applyKeys(
  ctx: Ctx,
  k: KeysData,
  privateKey: string,
): Promise<KeysData> {
  const now = new Date().toISOString();
  const dir = vmDirOf(ctx);
  const consolePub = await readText(`${dir}/${CONSOLE_PUB}`);
  const fail = (msg: string): KeysData => {
    ctx.logger.warning("Keys not applied to {vm}: {msg}", {
      vm: vmName(ctx),
      msg,
    });
    return {
      ...k,
      status: "error",
      checkedAt: now,
      lastError: msg.slice(0, 1000),
    };
  };
  if (!consolePub) {
    return fail(
      "VM has no console key (created before console keys; re-create it to manage keys)",
    );
  }
  const desiredFirst = await keysHash(consolePub, k.keys);
  // Through nox-agent when it can (no login, so it also repairs a guest whose console key was removed);
  // over SSH with the console key when it can't (an agent too old for get/put, or none answering).
  try {
    const viaAgent = await applyKeysViaAgent(
      ctx,
      k,
      consolePub,
      desiredFirst,
      now,
    );
    if (viaAgent) return viaAgent;
  } catch (e) {
    ctx.logger.info(
      "{vm}: couldn't apply keys through nox-agent ({err}); trying SSH",
      { vm: vmName(ctx), err: e instanceof Error ? e.message : String(e) },
    );
  }
  const ip = await guestIp(dir);
  if (!ip) return fail("VM has no IP address on record");
  const runner = ctx._runner ?? denoRunner;
  const desiredHash = await keysHash(consolePub, k.keys);
  try {
    return await withAgent(runner, privateKey, async (sock) => {
      const knownHosts = `${dir}/known_hosts`;
      let user = k.loginUser ?? ctx.globalArgs.loginUser ?? null;
      if (!user) {
        for (const u of LOGIN_CANDIDATES) {
          try {
            await guestRun(
              runner,
              sock,
              { ip, user: u, knownHosts },
              "true",
              undefined,
              ctx.signal,
            );
            user = u;
            break;
          } catch (e) {
            if (!isAuthFailure(e)) throw e;
          }
        }
        if (!user) {
          throw new Error(
            `the console key is not accepted for any of ${
              LOGIN_CANDIDATES.join(", ")
            }`,
          );
        }
        ctx.logger.info("Guest login user for {vm} is {user}", {
          vm: vmName(ctx),
          user,
        });
      }
      const t = { ip, user, knownHosts };
      const current = await guestRun(
        runner,
        sock,
        t,
        READ_KEYS,
        undefined,
        ctx.signal,
      );
      const next = await renderAuthorizedKeys(current, consolePub, k.keys);
      let driftFixedAt = k.driftFixedAt;
      if (next !== current) {
        // Changed by hand since vm last wrote the same desired state: say so.
        if (k.appliedHash === desiredHash) {
          driftFixedAt = now;
          ctx.logger.warning(
            "authorized_keys in {vm} had been edited; restored the managed section",
            { vm: vmName(ctx) },
          );
        }
        await guestRun(runner, sock, t, WRITE_KEYS, next, ctx.signal);
        const back = await guestRun(
          runner,
          sock,
          t,
          READ_KEYS,
          undefined,
          ctx.signal,
        );
        if (back !== next) {
          throw new Error("authorized_keys did not read back as written");
        }
        ctx.logger.info("Wrote {n} key(s) to {user}@{vm}", {
          n: k.keys.length,
          user,
          vm: vmName(ctx),
        });
      }
      return {
        ...k,
        loginUser: user,
        status: "in-sync" as const,
        desiredHash,
        appliedHash: desiredHash,
        appliedAt: next !== current || !k.appliedAt ? now : k.appliedAt,
        checkedAt: now,
        driftFixedAt,
        unmanagedKeys: (await unmanagedKeys(next)).length,
        lastError: null,
      };
    });
  } catch (e) {
    // A guest that started moments ago may not have its network or sshd up yet.
    if (!isAuthFailure(e) && await startedWithin(dir, BOOT_GRACE_MS)) {
      ctx.logger.info(
        "{vm} is still booting; keys will be applied by the next key sync",
        { vm: vmName(ctx) },
      );
      return { ...k, status: "pending", checkedAt: null, lastError: null };
    }
    if (isAuthFailure(e) && (k.loginUser ?? ctx.globalArgs.loginUser)) {
      return fail(
        `the guest no longer accepts the console key for ${
          k.loginUser ?? ctx.globalArgs.loginUser
        } ` +
          `(was the console key's line (vm-console@ or nox-console@) removed from ~/.ssh/authorized_keys?). Put it back from the VM's consoleKey data, ` +
          `then sync keys. ${e instanceof Error ? e.message : ""}`.trim(),
      );
    }
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/**
 * applyKeys through the guest's nox-agent: find the login user (the one given,
 * else the first usual one whose authorized_keys holds the console key), read
 * its authorized_keys, write the managed section back when it differs (0600, owned by
 * the user), and read it back. Null when the agent can't do it, so SSH is tried.
 */
async function applyKeysViaAgent(
  ctx: Ctx,
  k: KeysData,
  consolePub: string,
  desiredHash: string,
  now: string,
): Promise<KeysData | null> {
  const sock = `${vmDirOf(ctx)}/vsock.sock`;
  if (!(await pathExists(sock))) return null;
  const blob = consolePub.trim().split(/\s+/)[1] ?? "";
  const fileOf = async (user: string) => {
    const home = await agentHomeOf(sock, user);
    return home ? `${home}/.ssh/authorized_keys` : null;
  };
  let user = k.loginUser ?? ctx.globalArgs.loginUser ?? null;
  if (!user) {
    for (const u of LOGIN_CANDIDATES) {
      const f = await fileOf(u);
      if (f && blob && ((await agentGetFile(sock, f)) ?? "").includes(blob)) {
        user = u;
        break;
      }
    }
    if (!user) return null; // SSH tries each candidate and says which failed
    ctx.logger.info("Guest login user for {vm} is {user}", {
      vm: vmName(ctx),
      user,
    });
  }
  const file = await fileOf(user);
  if (!file) throw new Error(`there's no user ${user} in the guest`);
  const current = (await agentGetFile(sock, file)) ?? "";
  const next = await renderAuthorizedKeys(current, consolePub, k.keys);
  let driftFixedAt = k.driftFixedAt;
  if (next !== current) {
    if (k.appliedHash === desiredHash) {
      driftFixedAt = now;
      ctx.logger.warning(
        "authorized_keys in {vm} had been edited; restored the managed section",
        { vm: vmName(ctx) },
      );
    }
    await agentPutFile(sock, file, next, { mode: 0o600, owner: user });
    if ((await agentGetFile(sock, file)) !== next) {
      throw new Error("authorized_keys did not read back as written");
    }
    ctx.logger.info("Wrote {n} key(s) to {user}@{vm} through nox-agent", {
      n: k.keys.length,
      user,
      vm: vmName(ctx),
    });
  }
  return {
    ...k,
    loginUser: user,
    status: "in-sync" as const,
    desiredHash,
    appliedHash: desiredHash,
    appliedAt: next !== current || !k.appliedAt ? now : k.appliedAt,
    checkedAt: now,
    driftFixedAt,
    unmanagedKeys: (await unmanagedKeys(next)).length,
    lastError: null,
  };
}

const BOOT_GRACE_MS = 5 * 60_000;

/** Whether the VM was (re)started within `ms` (launched.hash is written at each start). */
async function startedWithin(dir: string, ms: number): Promise<boolean> {
  try {
    const m = (await Deno.stat(`${dir}/launched.hash`)).mtime;
    return !!m && Date.now() - m.getTime() < ms;
  } catch {
    return false;
  }
}

/** Record a change to the wanted keys and apply it now if the VM is running. */
async function changeKeys(ctx: Ctx, k: KeysData, privateKey: string) {
  const consolePub = (await readText(`${vmDirOf(ctx)}/${CONSOLE_PUB}`)) ?? "";
  k = { ...k, desiredHash: await keysHash(consolePub, k.keys) };
  const why = await unreachable(ctx);
  if (why) {
    ctx.logger.info(
      "{why}; the keys will be applied by the next key sync after it starts",
      { why },
    );
    k = { ...k, status: "pending", lastError: null };
  } else {
    k = await applyKeys(ctx, k, privateKey);
  }
  return { dataHandles: [await ctx.writeResource("keys", "keys", k)] };
}

/** VM behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/cloud-hypervisor",
  version: "2026.12.23.1",
  // One entry per version bump; the last must equal `version`.
  upgrades: [
    {
      toVersion: "2026.11.04.5",
      description:
        "Changes up to this version only added arguments with defaults (latest: optional loginUser); no migration needed",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.6",
      description:
        "cloud-init writes /etc/resolv.conf when the guest has none (Alpine); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.7",
      description:
        "The VM runs its host's selected cloud-hypervisor/firmware (host.upgrade + reapply); drop cloudHypervisorVersion",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const { cloudHypervisorVersion: _, ...rest } = old;
        return rest;
      },
    },
    {
      toVersion: "2026.11.04.8",
      description:
        "Stops sync the guest (SSH) before any hard stop and flush disks after; systemd stops press ACPI first. Only method arguments added; no migration",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.9",
      description:
        "VMs get a vsock device and nox-agent (installed from the seed ISO at first boot) when their config is next applied; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.10",
      description:
        "reboot and the pre-stop sync go through nox-agent when the guest has it; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.11",
      description:
        "sync stages nox-agent updates; new VMs get the agent launcher (apply on boot, roll back); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.12",
      description:
        "The config hash no longer includes the nox-agent install script's text (one-time hash change); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.13",
      description:
        "NICs take optional mtu and isolated (overlay networks); no migration",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.1",
      description:
        "Live migration methods (migrateExport/In/Out/Finish/Cleanup/Abort); the worker recorded in the host's spec wins over the definition's; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description:
        "Live migration of VMs on a host's local network: migrateIn takes the target's NICs, migrateSetIp moves a changed address in the guest; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.3",
      description:
        "Migration cleanup also removes disks under the host's storage path; a disk left by an earlier move away is replaced; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "Recognises overlay bridges of long or dashed network names (rz-x-<hash>); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.2",
      description:
        "Where nox-host can run VMs (nox-host caps), the unit's steps call it with launch.json instead of the generated scripts; arguments and the config hash unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "nox-host only: a VM's unit always calls nox-host with launch.json (create, update and reapply need it and remove the old step scripts; a running VM's unit switches in place); arguments and the config hash unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.2",
      description:
        "Adds setPrefix (a NIC's network was resized: new prefix in spec, seed and the running guest, no restart); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.3",
      description:
        "Methods other than sync keep the agent info sync last recorded (reapply, setPrefix and the like no longer clear it); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.4",
      description:
        "sync writes a new version only when something besides syncedAt changed, or every 10 minutes; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.5",
      description:
        "attachVolume/detachVolume methods (durable volumes in volumes.json, beside the spec); the vm data gains volumes; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.1",
      description:
        "Volumes reach the VM through /dev/mapper/nox-<serial> (attachVolume takes device); migrations carry them (migrateIn volumeSignal, migrateReleaseVolumes, migrateMapVolumes); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.2",
      description:
        "delete removes the VM's volume mappings (they held the provider's device open); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.3",
      description:
        "mapVolumes and unmapVolumes methods (a stopped VM's volumes are stopped too); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.2",
      description:
        "Rename: renameFrom (the new name's behavior takes over a stopped VM) and renameCleanup (the old name's data goes); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/cloud-hypervisor; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.15.1",
      description:
        "Keys are written through nox-agent (get/put, no login; repairs a guest whose console key was removed), over SSH only when the agent can't; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.17.1",
      description:
        "nested argument (default off) turns on nested virtualization; VM data reports nested; existing VMs unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.17.2",
      description:
        "resize can turn nested virtualization on or off (nested); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.18.1",
      description:
        "A VM on its host's local network can move while stopped (migrate-vm-nat-offline): a new address there is set by nox-agent once it boots; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.1",
      description:
        "migrateIn takes the target's NICs as targetNics (was nics), so a definition's own nics no longer reach it; definition arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.2",
      description:
        "Overlay bridges may be named ov-<id> (WireGuard ovw-<id>) as well as rz-<id>; setPrefix treats the two names as one bridge; adds setBridge (a NIC's bridge was renamed: no restart); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.11.1",
      description:
        "nested on a host that can't give it is refused up front by create, update, resize and migrateIn (aarch64, or KVM's nested=N; a VM already configured with nested on its host only warns); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "A VM's unit is vm@<vm>: a VM on nox-vm@<vm> moves when it isn't running (its next prepare or start, or the host's install); a running one stays on it until then, and every method finds it on either. New console keys are commented vm-console@<vm> (existing keys stay). The config hash spells /opt/vm and /var/lib/vm as /opt/nox and /var/lib/nox, so a host's move marks no VM restart-required. dataDir defaults to /var/lib/vm (/var/lib/nox on a host not moved yet; an explicit /var/lib/nox reaches the moved dir through its symlink); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.2",
      description:
        "delete and renameCleanup also forget the VM's console key in the vm-keys vault (and vault-rename's copy in nox-vm-keys) when they run on the serve; on a worker, which can't delete vault keys, the consoleKey record stays for the new forget method, which the delete-vm and rename-vm workflows run on the serve. delete also forgets the migration record; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "Protect one-time migration tokens in vm-keys and mark sender arguments sensitive. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.18.1",
      description:
        "The vm record's new id: the VM's immutable ID (UUID v4, in vm-id in its dir), set at create (its new optional id argument) or at the first record write of a VM from before IDs, kept through rename and migration (the export's vmId). Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.23.1",
      description:
        "create takes requireNew (default false): refuse a VM whose record or directory already exists; checkNew looks for them and the root disk without changing anything. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    vm: {
      description: "VM placement, process/VMM state, devices and config drift",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
    consoleKey: {
      description:
        "The VM's console SSH key; the private half is kept in the vm-keys vault",
      schema: ConsoleKeySchema,
      vaultName: CONSOLE_KEY_VAULT,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    migration: {
      description:
        "The VM's last live migration step on this behavior (export, incoming address and token, result)",
      schema: MigrationSchema,
      vaultName: CONSOLE_KEY_VAULT,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    keys: {
      description:
        "User SSH keys kept in the guest's authorized_keys, and whether the guest has them",
      schema: KeysSchema,
      lifetime: "infinite",
      garbageCollection: 20,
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
    adopt: {
      description:
        "Adopt the old behavior's latest resources during type migration",
      arguments: z.object({
        records: z.array(AdoptRecord).describe(
          "The old behavior's latest resources",
        ),
      }),
      execute: adoptMethod.execute,
    },
    checkNew: {
      description:
        "On the host a VM is about to be made on: refuse when anything is there under its name (its record, its directory or its root disk <vm>-root). Changes and records nothing. create-vm runs it first with requireNew.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const why = notNew(`VM ${vmName(ctx)}`, await vmLeftovers(ctx, true));
        if (why) throw new Error(why);
        return { dataHandles: [] };
      },
    },
    create: {
      description:
        "Write VM config, cloud-init seed and supervisor unit (does not start). Idempotent (with requireNew: refused when the VM exists).",
      arguments: CreateArgs,
      execute: async (args: z.input<typeof CreateArgs>, ctx: Ctx) => {
        if (args.requireNew) {
          await requireHypervisorHost();
          // Not its disk: the caller made that for it.
          const why = notNew(
            `VM ${vmName(ctx)}`,
            await vmLeftovers(ctx, false),
          );
          if (why) throw new Error(why);
        }
        const { data, newKey } = await applyConfig(
          ctx,
          true,
          false,
          args.id ?? null,
        );
        const out = await write(ctx, data);
        if (newKey) {
          out.dataHandles.push(
            await ctx.writeResource("consoleKey", "consoleKey", newKey),
          );
        }
        // A new VM never takes keys left behind by an earlier one of its name.
        if (args.requireNew || !(await ctx.readResource("keys"))) {
          // cloud-init installs these at first boot; the first key sync moves them into the managed section.
          out.dataHandles.push(
            await ctx.writeResource("keys", "keys", await createKeys(ctx)),
          );
        }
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
    reapply: {
      description:
        "Re-apply the VM's saved config (keeping any resize) with the host's currently selected cloud-hypervisor and firmware, e.g. after host.upgrade. A running VM switches on `restart`.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHandle(ctx);
        const spec = GlobalArgsSchema.parse(await loadSpec(ctx));
        // Keep identity/placement arguments from the definition; the rest from the saved spec.
        const next: GlobalArgs = {
          ...spec,
          worker: spec.worker ?? ctx.globalArgs.worker,
          dataDir: ctx.globalArgs.dataDir,
        };
        const { data } = await applyConfig({ ...ctx, globalArgs: next });
        ctx.logger.info(
          "{name}: config uses cloud-hypervisor {ch}, firmware {fw}{restart}",
          {
            name: vmName(ctx),
            ch: data.chVersion ?? "(override)",
            fw: data.firmwareTag ?? "(override)",
            restart: data.restartRequired ? "; restart to switch" : "",
          },
        );
        return await write(ctx, data);
      },
    },
    resize: {
      description:
        "Change vCPUs, memory and/or nested virtualization, keeping disks, NICs and cloud-init from the spec saved on the host. A running VM picks it up on `restart`. Note: `update` re-applies the definition's own arguments.",
      arguments: ResizeArgs,
      execute: async (args: z.infer<typeof ResizeArgs>, ctx: Ctx) => {
        await requireHandle(ctx);
        const next = resizedSpec(await loadSpec(ctx), args);
        ctx.logger.info(
          "Modifying {name}: {vcpus} vCPU / {mem} MiB, nested virt {nested}",
          {
            name: vmName(ctx),
            vcpus: next.vcpus,
            mem: next.memoryMb,
            nested: next.nested ? "on" : "off",
          },
        );
        return await write(
          ctx,
          (await applyConfig({ ...ctx, globalArgs: next })).data,
        );
      },
    },
    attachVolume: {
      description:
        "Give the VM a durable volume (its block device on this host): saved in its config and, while it runs, hot-plugged. No restart.",
      arguments: AttachVolumeArgs,
      execute: async (args: z.infer<typeof AttachVolumeArgs>, ctx: Ctx) =>
        await write(ctx, await attachVolume(ctx, args)),
    },
    detachVolume: {
      description:
        "Take a durable volume off the VM: unplugged while it runs (unmount it in the guest first), and out of its config. No restart.",
      arguments: DetachVolumeArgs,
      execute: async (args: z.infer<typeof DetachVolumeArgs>, ctx: Ctx) =>
        await write(ctx, await detachVolume(ctx, args)),
    },
    setPrefix: {
      description:
        "The network of one of the VM's NICs was resized: save the new prefix in its spec and seed, and change the running guest's netmask in place (nox-agent setprefix). No restart.",
      arguments: SetPrefixArgs,
      execute: async (args: z.infer<typeof SetPrefixArgs>, ctx: Ctx) =>
        await write(ctx, await setPrefix(ctx, args)),
    },
    setBridge: {
      description:
        "A bridge the VM's NICs use was renamed (rz-<id> to ov-<id>): its NICs on `from` name `to` in its spec, seed and config. Refused unless `to` is a bridge on this host; a no-op when no NIC names `from`. A running VM whose taps sit on `to` needs no restart.",
      arguments: SetBridgeArgs,
      execute: async (args: z.infer<typeof SetBridgeArgs>, ctx: Ctx) =>
        await write(ctx, await setBridge(ctx, args)),
    },
    start: {
      description: "Start the VM and wait for the VMM to report Running",
      arguments: StartArgs,
      execute: async (args: z.infer<typeof StartArgs>, ctx: Ctx) =>
        await write(ctx, await doStart(ctx, args)),
    },
    stop: {
      description: "ACPI shutdown, then hard-stop after the timeout",
      arguments: StopArgs,
      execute: async (args: z.infer<typeof StopArgs>, ctx: Ctx) =>
        await write(ctx, await doStop(ctx, args)),
    },
    restart: {
      description: "Stop then start (applies config changes from `update`)",
      arguments: StopArgs.extend(StartArgs.shape),
      execute: async (
        args: z.infer<typeof StopArgs> & z.infer<typeof StartArgs>,
        ctx: Ctx,
      ) => {
        await doStop(ctx, args);
        return await write(ctx, await doStart(ctx, args));
      },
    },
    reboot: {
      description:
        "Reboot the guest (no config change): cleanly through nox-agent when the VM has it, else a VMM reset after syncing the guest over SSH.",
      arguments: RebootArgs,
      execute: async (args: z.infer<typeof RebootArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        // A clean reboot through the guest's init when nox-agent is there; otherwise sync, then reset.
        let clean = false;
        if (await pathExists(`${dir}/vsock.sock`)) {
          try {
            clean = (await agentRun(`${dir}/vsock.sock`, "reboot")).ok;
          } catch (err) {
            ctx.logger.warning(
              "nox-agent didn't take the reboot ({err}); resetting instead",
              { err: String((err as Error).message ?? err) },
            );
          }
        }
        if (clean) {
          ctx.logger.info("{vm} is rebooting cleanly (nox-agent)", {
            vm: vmName(ctx),
          });
        } else {
          await guestSync(ctx, args.consoleKey, "the reset");
          await (ctx._ch ?? new ChClient(`${dir}/api.sock`)).reboot();
          ctx.logger.info("{vm} was reset by the VMM", { vm: vmName(ctx) });
        }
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
      description:
        "Refresh process/VMM state (captures the log tail when the VM has failed) and nox-agent's version, staging the host's build when it is newer than the guest's and dropping a staged one when the guest runs the host's build or a newer one",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const moved = await movedAway(ctx);
        if (moved) {
          ctx.logger.info(
            "{name} moved to {to}; nothing to record from this host",
            { name: vmName(ctx), to: moved },
          );
          return { dataHandles: [] };
        }
        const h = await requireHandle(ctx);
        const { runner, sup } = deps(ctx, h.kind);
        const data = await observe(ctx, h, sup);
        // Keep nox-agent current: stage the host's build when it is newer than the guest's (applies at its next boot).
        if (data.state === "running" && data.vsockSocket) {
          const log = (msg: string, props: Record<string, unknown>) =>
            ctx.logger.info(msg, props);
          data.agent = await agentCheckAndStage(
            data.vsockSocket,
            await readHostAgent(runner, GUEST_AGENT, log),
            log,
          );
        } else {
          const prev = (await ctx.readResource("vm")) as VmData | null;
          data.agent = prev?.agent ?? null;
        }
        // Most syncs find nothing new: no new version then (besides a heartbeat now and then).
        const prev = (await ctx.readResource("vm")) as VmData | null;
        if (
          !worthWriting(
            prev as Record<string, unknown> | null,
            data as unknown as Record<string, unknown>,
            ["syncedAt"],
            "syncedAt",
          )
        ) {
          return { dataHandles: [] };
        }
        return await write(ctx, data);
      },
    },
    addKey: {
      description:
        "Add a labelled SSH public key to the guest's default user (applied now if the VM is running, else by the next key sync). Re-adding the same key under the same label is a no-op.",
      arguments: AddKeyArgs,
      execute: async (args: z.infer<typeof AddKeyArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        await requireHandle(ctx);
        const k = await loadKeys(ctx);
        const parsed = await parsePublicKey(args.publicKey);
        const same = k.keys.find((x) => x.fingerprint === parsed.fingerprint);
        if (same && same.label !== args.label) {
          throw new Error(
            `that key is already on ${vmName(ctx)} as "${same.label}"`,
          );
        }
        if (!same) {
          if (k.keys.some((x) => x.label === args.label)) {
            throw new Error(
              `${vmName(ctx)} already has a key labelled "${args.label}"`,
            );
          }
          if (k.keys.length >= 64) {
            throw new Error("a VM can have at most 64 keys");
          }
          k.keys.push({
            label: args.label,
            ...parsed,
            addedAt: new Date().toISOString(),
            addedBy: args.addedBy ?? null,
          });
        }
        return await changeKeys(ctx, k, args.consoleKey);
      },
    },
    removeKey: {
      description:
        "Remove a key (by label or fingerprint) from the guest; applied now if the VM is running, else by the next key sync",
      arguments: RemoveKeyArgs,
      execute: async (args: z.infer<typeof RemoveKeyArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        await requireHandle(ctx);
        const k = await loadKeys(ctx);
        const keep = k.keys.filter((x) =>
          x.label !== args.key && x.fingerprint !== args.key
        );
        if (keep.length === k.keys.length) {
          ctx.logger.info("{vm} has no key {key}; checking the guest anyway", {
            vm: vmName(ctx),
            key: args.key,
          });
        }
        return await changeKeys(ctx, { ...k, keys: keep }, args.consoleKey);
      },
    },
    syncKeys: {
      description:
        "Make the guest's managed authorized_keys section match the keys data. Skips stopped VMs, and running VMs already applied and checked within maxAgeMinutes (writes no data then).",
      arguments: SyncKeysArgs,
      execute: async (args: z.infer<typeof SyncKeysArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        if (await movedAway(ctx)) return { dataHandles: [] };
        await requireHandle(ctx);
        const k = await loadKeys(ctx);
        const consolePub = (await readText(`${vmDirOf(ctx)}/${CONSOLE_PUB}`)) ??
          "";
        const desiredHash = await keysHash(consolePub, k.keys);
        const why = await unreachable(ctx);
        if (why) {
          ctx.logger.info("{why}; skipping key sync", { why });
          return { dataHandles: [] };
        }
        const age = k.checkedAt
          ? Date.now() - Date.parse(k.checkedAt)
          : Infinity;
        if (
          k.status === "in-sync" && k.appliedHash === desiredHash &&
          age < args.maxAgeMinutes * 60_000
        ) {
          return { dataHandles: [] };
        }
        const next = await applyKeys(
          ctx,
          { ...k, desiredHash },
          args.consoleKey,
        );
        return { dataHandles: [await ctx.writeResource("keys", "keys", next)] };
      },
    },
    console: {
      description:
        "Capture the serial console and supervisor log tail as a file",
      arguments: ConsoleArgs,
      execute: async (args: z.infer<typeof ConsoleArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const dir = layout(ctx.globalArgs.dataDir).vmDir(vmName(ctx));
        const consoleTail = ((await readText(`${dir}/console.log`)) ?? "")
          .split("\n").slice(-args.lines).join("\n");
        const journal = await sup.logs(h, args.lines);
        const text =
          `== serial console (${dir}/console.log) ==\n${consoleTail}\n\n== supervisor log ==\n${journal}\n`;
        const handle = await ctx.createFileWriter("console", "console")
          .writeText(text);
        return { dataHandles: [handle] };
      },
    },
    migrateExport: {
      description:
        "Live migration, on the source: record what the target needs to build the same VM (read-only)",
      arguments: z.object({ offline: OfflineArg }),
      execute: async (args: { offline: boolean }, ctx: Ctx) => ({
        dataHandles: [
          await migrateRecord(ctx, await migrateExport(ctx, args.offline)),
        ],
      }),
    },
    migrateIn: {
      description:
        "Live migration, on the target: build the VM here, start its cloud-hypervisor waiting for the migration, and nox-migrate receive",
      arguments: MigrateInArgs,
      execute: async (args: z.infer<typeof MigrateInArgs>, ctx: Ctx) => ({
        dataHandles: [await migrateRecord(ctx, await migrateIn(ctx, args))],
      }),
    },
    migrateOut: {
      description:
        "Live migration, on the source: move the running VM to the target; on failure it keeps running here",
      arguments: MigrateOutArgs,
      execute: async (args: z.infer<typeof MigrateOutArgs>, ctx: Ctx) => ({
        dataHandles: [await migrateRecord(ctx, await migrateOut(ctx, args))],
      }),
    },
    migrateFinish: {
      description:
        "Live migration, on the target: the VM runs here; make it this host's (unit, boot start) and record it",
      arguments: z.object({ offline: OfflineArg }),
      execute: async (args: { offline: boolean }, ctx: Ctx) => {
        const data = await migrateFinish(ctx, args.offline);
        return {
          dataHandles: [
            await ctx.writeResource("vm", "vm", data),
            await migrateRecord(ctx, {
              ...emptyMigration("finished"),
              target: data.worker,
            }),
          ],
        };
      },
    },
    migrateSetIp: {
      description:
        "Live migration, on the target after migrateFinish: give the guest the address it got here, when it changed (nox-agent setip). A no-op otherwise.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const done = await migrateSetIp(ctx);
        ctx.logger.info(
          done.length
            ? "{name}'s address moved: {d}"
            : "{name} kept its address",
          { name: vmName(ctx), d: done.join(", ") },
        );
        return { dataHandles: [] };
      },
    },
    migrateCleanup: {
      description:
        "Live migration, on the source after migrateFinish: remove the VM's unit, files and disks from this host (refused while it runs here)",
      arguments: MigrateCleanupArgs,
      execute: async (args: z.infer<typeof MigrateCleanupArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = handleOf(
          ctx,
          (await ctx.readResource("vm")) as VmData | null,
        );
        const { sup } = deps(ctx, h.kind);
        const st = (await sup.status(h)).state;
        if (st === "running" || st === "starting" || st === "stopping") {
          throw new Error(
            `${vmName(ctx)} is ${st} on this host; not removing it`,
          );
        }
        const removed = await removeHere(
          ctx,
          h,
          await configDisks(vmDirOf(ctx)),
        );
        await Deno.mkdir(movedNote(ctx).replace(/\/[^/]+$/, ""), {
          recursive: true,
          mode: 0o700,
        });
        await Deno.writeTextFile(
          movedNote(ctx),
          JSON.stringify({ to: args.to, at: new Date().toISOString() }) + "\n",
        );
        ctx.logger.info("Removed {name} from this host ({n} disk files)", {
          name: vmName(ctx),
          n: removed.length,
        });
        return {
          dataHandles: [await migrateRecord(ctx, emptyMigration("cleaned"))],
        };
      },
    },
    migrateReleaseVolumes: {
      description:
        "Live migration, on the source after the hand-over: let go of the VM's volumes (their mappings go once the old VM has), so their provider can move them to the target.",
      arguments: z.object({ waitSeconds: z.number().int().min(0).default(30) }),
      execute: async (args: { waitSeconds: number }, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        for (const v of await readVolumes(vmDirOf(ctx))) {
          const n = dmName(v.serial);
          const deadline = Date.now() + args.waitSeconds * 1000;
          while ((await dmOpenCount(runner, n)) > 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
          }
          // The VM runs on the target now: nothing here may write the volume again.
          await dmRemove(runner, n, true);
          ctx.logger.info("Let go of volume {name} here", { name: v.name });
        }
        return { dataHandles: [] };
      },
    },
    migrateMapVolumes: {
      description:
        "Live migration, on the target once the VM's volumes have moved here: map each in under the running VM (its held I/O goes on) and keep the device for its next start.",
      arguments: MapVolumesArgs,
      execute: async (args: z.infer<typeof MapVolumesArgs>, ctx: Ctx) => {
        await mapVolumesHere(ctx, args);
        return { dataHandles: [] };
      },
    },
    mapVolumes: {
      description:
        "Before a stopped VM starts: map each of its volumes in from its device on this host (their provider started them; the device may differ from last time) and keep it for later starts.",
      arguments: MapVolumesArgs,
      execute: async (args: z.infer<typeof MapVolumesArgs>, ctx: Ctx) => {
        await mapVolumesHere(ctx, args);
        return { dataHandles: [] };
      },
    },
    unmapVolumes: {
      description:
        "After the VM stops: remove its volumes' mappings, so their provider can stop their devices. Refused while the VM runs. Its next start (mapVolumes, or the unit's volumes-up) maps them again.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const h = await requireHandle(ctx);
        const { sup } = deps(ctx, h.kind);
        const s = (await sup.status(h)).state;
        if (s !== "stopped" && s !== "failed" && s !== "absent") {
          throw new Error(`${vmName(ctx)} is ${s}; stop it first`);
        }
        const runner = ctx._runner ?? denoRunner;
        for (const v of await readVolumes(vmDirOf(ctx))) {
          if (!v.path.startsWith("/dev/mapper/")) continue;
          await dmRemove(runner, dmName(v.serial));
          ctx.logger.info("Let go of volume {name} ({device})", {
            name: v.name,
            device: v.device ?? "",
          });
        }
        return { dataHandles: [] };
      },
    },
    migrateAbort: {
      description:
        "Live migration, on the target after a failure: undo migrateIn (stop the waiting cloud-hypervisor, remove the files and disks). Refused once the VM runs here.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const name = vmName(ctx);
        const dir = vmDirOf(ctx);
        if (!(await pathExists(`${dir}/${INCOMING_MARKER}`))) {
          ctx.logger.info("No unfinished migration of {name} into this host", {
            name,
          });
          return { dataHandles: [] };
        }
        const api = ctx._ch ?? new ChClient(`${dir}/api.sock`);
        const state = await api.info().then((i) => i.state).catch(() => null);
        if (state === "Running" || state === "Paused") {
          throw new Error(
            `${name} is ${state} here: the migration completed. Run migrateFinish here, not abort.`,
          );
        }
        const runner = ctx._runner ?? denoRunner;
        await runner.run("systemctl", ["stop", `nox-migrate-in-${name}`], {
          allowFailure: true,
        });
        // The VM stays on the source: drop any route to it here (the receiver routes it at the pause).
        try {
          const rz = rhizomeNic(
            GlobalArgsSchema.parse(
              JSON.parse(await Deno.readTextFile(`${dir}/${SPEC_FILE}`)),
            ).nics,
          );
          if (rz) {
            await runner.run("ip", [
              "route",
              "del",
              `${rz.ip}/32`,
              "dev",
              rz.bridge,
              "proto",
              "static",
            ], { allowFailure: true });
          }
        } catch { /* no spec: nothing was routed */ }
        const h = handleOf(ctx, null);
        const { sup } = deps(ctx, h.kind);
        await sup.kill(h).catch(() => {});
        // The stand-ins for its volumes (they stayed on the source).
        for (const v of await readVolumes(dir).catch(() => [])) {
          await dmRemove(runner, dmName(v.serial), true).catch(() => {});
        }
        const removed = await removeHere(ctx, h, await configDisks(dir));
        await runner.run("systemctl", ["daemon-reload"]);
        ctx.logger.info(
          "Undid the migration of {name} into this host ({n} disk files removed)",
          { name, n: removed.length },
        );
        return {
          dataHandles: [await migrateRecord(ctx, emptyMigration("aborted"))],
        };
      },
    },
    renameFrom: {
      description:
        "Rename, on the new name's behavior: take over the stopped VM `from` on this host (its unit, dir and moved disks get the new name; instance-id, MACs, addresses and keys stay; the guest's hostname follows at its next boot). Safe to run again.",
      arguments: RenameFromArgs,
      execute: async (args: z.infer<typeof RenameFromArgs>, ctx: Ctx) => {
        const { data, consoleKey } = await renameFrom(ctx, args);
        const out = await write(ctx, data);
        if (consoleKey) {
          out.dataHandles.push(
            await ctx.writeResource("consoleKey", "consoleKey", consoleKey),
          );
        }
        if (args.keys) {
          out.dataHandles.push(
            await ctx.writeResource("keys", "keys", args.keys),
          );
        }
        return out;
      },
    },
    renameCleanup: {
      description:
        "Rename, on the old name's behavior after renameFrom: forget the VM under this name (refused while its dir or unit is still here)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const name = vmName(ctx);
        if (await pathExists(vmDirOf(ctx))) {
          throw new Error(
            `${vmDirOf(ctx)} is still here; not forgetting ${name}`,
          );
        }
        const { sup } = deps(ctx, ctx.globalArgs.supervisor);
        const st = (await sup.status({
          kind: ctx.globalArgs.supervisor,
          ref: unitName(name),
        })).state;
        if (st !== "absent" && st !== "stopped") {
          throw new Error(`${unitName(name)} is ${st}; not forgetting ${name}`);
        }
        await forgetVm(ctx);
        ctx.logger.info("Forgot {name} (renamed)", { name });
        return { dataHandles: [] };
      },
    },
    forget: {
      description:
        "After delete or renameCleanup ran on a worker: delete the VM's console key, migration tokens and leftover data. Runs on the serve (a worker can't delete vault keys); refused while the VM's record is still here. Safe to run again.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        if (await ctx.readResource("vm")) {
          throw new Error(
            `VM ${ctx.definition.name} is still here; delete it (or renameCleanup) first`,
          );
        }
        if (!canDeleteKeys(ctx)) {
          throw new Error(
            "forget deletes vault keys, which only the serve can do; run it there, not on a worker",
          );
        }
        await forgetVm(ctx);
        ctx.logger.info("Forgot {name} and its console key", {
          name: ctx.definition.name,
        });
        return { dataHandles: [] };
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
        if (
          s.state === "running" || s.state === "starting" ||
          s.state === "stopping"
        ) {
          if (!args.force) {
            throw new Error(
              `VM ${name} is ${s.state}; stop it first or pass force`,
            );
          }
          ctx.logger.info("Force-stopping {name} before deleting it", { name });
          if (prev) await doStop(ctx, { force: true }, true);
        }
        await sup.remove(h);
        // Its durable volumes stay (their own behaviors), but their mappings here go, or they'd
        // hold the provider's device open and it couldn't be released or moved. The VM is gone.
        const dir = layout(ctx.globalArgs.dataDir).vmDir(name);
        for (const v of await readVolumes(dir).catch(() => [])) {
          if (v.path.startsWith("/dev/mapper/")) {
            await dmRemove(ctx._runner ?? denoRunner, dmName(v.serial), true);
          }
        }
        await Deno.remove(dir, { recursive: true }).catch(() => {});
        await ctx.deleteResource("vm");
        await forgetVm(ctx);
        ctx.logger.info("Deleted VM {name}", { name });
        return { dataHandles: [] };
      },
    },
  },
};
