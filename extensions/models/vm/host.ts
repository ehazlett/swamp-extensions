/**
 * `@ehazlett/vm/host` — one instance per hypervisor host. `install` prepares
 * the host (data dirs, OS packages, pinned cloud-hypervisor + firmware and the
 * pinned helpers nox-host, nox-migrate and nox-agent for the host's
 * architecture); both methods report capacity, storage, tooling,
 * capabilities, and what VM data says is placed on the host.
 *
 * @module
 */
import {
  CONSOLE_PUB,
  keysDueByChange,
  observeVm,
  readText,
  type VmData,
  VmSchema,
} from "./_lib/vmstatus.ts";
import {
  agentCheckAndStage,
  agentGetFile,
  agentHomeOf,
} from "./_lib/noxagent.ts";
import { worthWriting } from "../_lib/host/worthwriting.ts";
import {
  type LbStateLike,
  lbStatusChanged,
  type MemberLike,
  overlayDue as dueNetworks,
  parseLinks,
  parseWgAllDump,
} from "./_lib/hostwatch.ts";
import { gatewayStatus } from "./_lib/guestgateway.ts";
import { INCOMING_MARKER, MIGRATE_DIR } from "./_lib/migrate.ts";
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import {
  commandExists,
  denoRunner,
  pathExists,
  type Runner,
  writeIfChanged,
} from "../_lib/host/exec.ts";
import {
  AbsPath,
  DEFAULT_DATA_DIR,
  kvmPresent,
  layout,
  nestedKvm,
  requireHypervisorHost,
} from "../_lib/host/paths.ts";
import {
  ARTIFACT_ROOT,
  chComponent,
  chPaths,
  CLOUD_HYPERVISOR,
  DEFAULT_CH_VERSION,
  DEFAULT_FW_TAG,
  FIRMWARE_RELEASES,
  firmwarePath,
  hostArch,
  installedVersions,
  LATEST_FW_TAG,
} from "./_lib/artifacts.ts";
import {
  checkRatio,
  checkStorageDir,
  effectiveCapacity,
  type HostConfig,
  HostConfigSchema,
  readHostConfig,
  writeHostConfig,
} from "./_lib/hostconfig.ts";
import { ensureArtifact, ensurePackages } from "./_lib/install.ts";
import {
  chooseHelpers,
  HELPER_PATHS as HELPER_DEST,
  type HelperArgs,
  HelperChecksumsSchema,
  helperPlan,
  HELPERS,
  type HelperSettings,
  helpersManagedElsewhere,
  type HelperState,
  installHelpers,
  LATEST_HELPER_VERSION,
  originOf,
  resolveHelperSource,
} from "./_lib/helpers.ts";
import {
  type Supervisor,
  supervisorFor,
  type SupervisorHandle,
} from "./_lib/supervisor/mod.ts";
import { SystemdSupervisor, unitName } from "./_lib/supervisor/systemd.ts";
import { HOST_BIN, hostCan, MIGRATE_BIN } from "./_lib/migrate.ts";
import {
  dirMoves,
  type HostMoveEnv,
  hostMovePlan,
  movedPath,
  moveHostDirs,
  moveHostRest,
  OLD_SYSCTL_FILE,
  SYSCTL_FILE,
} from "./_lib/hostmove.ts";
import { OPT_DIR } from "../_lib/host/paths.ts";
import { GUEST_AGENT } from "./_lib/consoleagent.ts";

/** A file's SHA-256 (hex), or null if it isn't there. */
async function fileSha256(path: string): Promise<string | null> {
  try {
    const d = await crypto.subtle.digest("SHA-256", await Deno.readFile(path));
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

/** nox-bootstrap, on a host nox manages (it joined through a nox UI's Connect); optional. */
const BOOTSTRAP_BIN = "/usr/local/bin/nox-bootstrap";
import { agentActive, agentSource, installAgent } from "./_lib/consoleagent.ts";

/** The types whose records check compares with what it sees here. */
const MEMBER_TYPE = "@ehazlett/network/overlay/member";
const LB_TYPE = "@ehazlett/lb/balancer";

const GlobalArgsSchema = z.object({
  worker: z.string().optional().describe(
    "swamp worker name for this host (set by create-vm); defaults to the hostname",
  ),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR).describe(
    "Root for vm's host state (VM runtime dirs, network scripts, host.json); VM disks and images default here too. The default is /var/lib/vm (/var/lib/nox on a host install hasn't moved yet); an explicit /var/lib/nox reaches the moved dir through its symlink",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Tools vm's types shell out to. */
export const REQUIRED_TOOLS = [
  "ip",
  "nft",
  "cp",
  "stat",
  "df",
  "fallocate",
  "qemu-img",
  "genisoimage",
  "systemctl",
  "journalctl",
  "fuser",
  "sha256sum",
  "curl",
  "ssh",
  "ssh-agent",
  "ssh-add",
];

/** VM types whose data is counted toward placement on this host. */
const VM_TYPES = ["@ehazlett/vm/cloud-hypervisor"];

/** The first CPU's model and feature flags, from /proc/cpuinfo's text (undefined without flags). */
export function cpuInfo(
  text: string,
): { model: string; flags: string[] } | undefined {
  const first = text.split(/\n\s*\n/)[0];
  const field = (k: string) =>
    new RegExp(`^${k}\\s*:\\s*(.*)$`, "m").exec(first)?.[1]?.trim();
  const flags = (field("flags") ?? field("Features") ?? "").split(/\s+/).filter(
    Boolean,
  );
  if (!flags.length) return undefined;
  const model = field("model name") ??
    (field("CPU implementer")
      ? `${field("CPU implementer")}/${field("CPU part") ?? "?"}`
      : "unknown");
  return { model, flags: [...new Set(flags)].sort() };
}

/** A pinned cloud-hypervisor release this host's kernel is too old for. */
const KernelGateSchema = z.object({
  version: z.string(),
  minKernel: z.string().describe(
    "Oldest host kernel (major.minor) it supports",
  ),
  kernel: z.string().describe("This host's kernel release"),
});

const HostSchema = z.object({
  hostname: z.string(),
  kernel: z.string(),
  arch: z.string(),
  cpus: z.number(),
  cpu: z.object({
    model: z.string(),
    flags: z.array(z.string()).describe(
      "/proc/cpuinfo flags (x86) or Features (arm64): a running VM moves live only to a host with all of its host's",
    ),
  }).optional().describe("The CPU's model and features"),
  memoryBytes: z.number(),
  memoryAvailableBytes: z.number(),
  dataDir: z.string(),
  storageDir: z.string().describe(
    "Where new VM disks and base images go (see configure)",
  ),
  settings: HostConfigSchema,
  storage: z.object({
    fsType: z.string(),
    totalBytes: z.number(),
    freeBytes: z.number(),
    reflink: z.boolean(),
  }),
  tools: z.record(z.string(), z.boolean()),
  missingTools: z.array(z.string()),
  capabilities: z.object({
    kvm: z.boolean(),
    nested: z.boolean().optional().describe(
      "KVM has nested virtualization on (kvm_intel/kvm_amd's nested parameter), so its VMs can have it; x86_64 only",
    ),
    cloudHypervisor: z.object({
      version: z.string().nullable(),
      binary: z.string(),
      firmwarePath: z.string(),
      firmware: z.boolean(),
      usable: z.boolean(),
    }),
    migration: z.object({
      version: z.string().nullable().describe(
        "nox-migrate's version (null: not installed; install puts the helpers in place)",
      ),
    }).optional().describe("Live migration in or out of this host"),
    bootstrap: z.object({
      version: z.string().nullable().describe(
        "nox-bootstrap's version, on a host nox manages (null: it joined before nox-bootstrap)",
      ),
    }).optional().describe(
      "nox-bootstrap, on a host nox manages (optional): it joined the host and updates or removes the components nox installs",
    ),
    noxHost: z.object({
      version: z.string().nullable().describe(
        "nox-host's version (null: not installed yet; install adds it)",
      ),
      scriptUnits: z.array(z.string()).optional().describe(
        "Units still running the shell scripts from before nox-host (install moves them to it)",
      ),
    }).optional().describe(
      "nox-host, which applies networks and runs the steps around VMs",
    ),
    guestAgent: z.object({
      sha256: z.string().nullable().describe(
        "SHA-256 of the host's nox-agent copy (null: none); new and rebooted VMs get this build",
      ),
    }).optional().describe(
      "The in-guest agent (nox-agent) this host gives its VMs",
    ),
  }),
  components: z.object({
    cloudHypervisor: z.object({
      selected: z.string().describe(
        "Version new and re-applied VM configs use",
      ),
      latest: z.string().describe(
        "Newest pinned version this host's kernel can run (what upgrade installs)",
      ),
      installed: z.array(z.string()),
      updateAvailable: z.boolean(),
      heldBack: KernelGateSchema.optional().describe(
        "The newest pinned version, when this host's kernel is too old for it (the host stays on latest)",
      ),
      unsupported: KernelGateSchema.optional().describe(
        "The selected version, when this host's kernel is too old for it (its VMs run an unsupported VMM)",
      ),
    }),
    firmware: z.object({
      selected: z.string(),
      latest: z.string(),
      installed: z.array(z.string()),
      updateAvailable: z.boolean(),
    }),
    helpers: z.object({
      selected: z.string().describe(
        "Helper release the host keeps (install puts it in place)",
      ),
      latest: z.string().describe("Newest pinned helper release"),
      source: z.string().nullable().describe(
        "URL template chosen for this host (null: none chosen; the public release, or nox-bootstrap's on a host it manages)",
      ),
      customChecksums: z.boolean().describe(
        "Checked against checksums given for builds of one's own, not vm's pins",
      ),
      managedBy: z.string().nullable().describe(
        "What keeps the helpers instead of install/upgrade (nox-bootstrap), or null",
      ),
      files: z.record(z.string(), z.enum(["pinned", "other", "missing"]))
        .describe(
          "Each helper against the selected release's checksum: pinned, another build, or missing",
        ),
      updateAvailable: z.boolean(),
    }).optional().describe(
      "nox-host, nox-migrate and nox-agent: vm's host helpers",
    ),
  }),
  ready: z.boolean(),
  worker: z.string(),
  vms: z.array(z.object({
    name: z.string(),
    type: z.string(),
    state: z.string().describe("State in the VM's latest data"),
    observedState: z.string().describe("Process state seen on the host now"),
    drift: z.boolean().describe(
      "Data and host disagree; run the VM's sync (check-hosts does)",
    ),
    vcpus: z.number(),
    memoryMb: z.number(),
    keys: z.object({ status: z.string(), lastError: z.string().nullable() })
      .nullable()
      .describe(
        "SSH key sync state from the VM's keys data (null when it has none)",
      ),
    chVersion: z.string().nullable().describe(
      "cloud-hypervisor version in the VM's applied config",
    ),
    restartRequired: z.boolean().describe(
      "Running an older config than the one applied",
    ),
    disks: z.array(z.string()).describe("Disk file paths"),
  })),
  orphans: z.array(
    z.object({ name: z.string(), kind: z.enum(["unit", "dir"]) }),
  ).describe(
    "VM units or runtime dirs on the host with no VM data",
  ),
  health: z.object({ ok: z.boolean(), issues: z.array(z.string()) }),
  keysDue: z.array(z.string()).optional().describe(
    "Running VMs here whose SSH keys need a sync (check works it out; check-hosts runs syncKeys on them)",
  ),
  overlayDue: z.array(z.string()).optional().describe(
    "Overlay networks whose member record for this host is out of date (check-hosts runs the member's sync on them)",
  ),
  lbsDue: z.array(z.string()).optional().describe(
    "Load balancers here whose record no longer matches what their gateway reports (check-hosts runs their status)",
  ),
  layout: z.object({
    names: z.enum(["vm", "nox", "partial"]).describe(
      "vm: on vm's own names (/var/lib/vm, /opt/vm, vm@, vm-net@, vm0), apart from running VMs in staged; nox: still on the old ones (/var/lib/nox, nox-vm@, nox0…); partial: part way",
    ),
    pending: z.array(z.string()).describe(
      "What install would still move, one line each (empty on vm's names)",
    ),
    staged: z.array(z.string()).optional().describe(
      "VMs still running on their old unit (nox-vm@) with vm@ in place to start them from now on: nothing left for install to do, they move at their next start or boot",
    ),
  }).optional().describe(
    "Which host-side names this host uses; install moves it off the old ones in place",
  ),
  committed: z.object({ vcpus: z.number(), memoryMb: z.number() }),
  capacity: z.object({ vcpus: z.number(), memoryMb: z.number() })
    .describe(
      "What VMs may be given: the hardware times the host's oversubscription ratios",
    ),
  syncedAt: z.string(),
});
type HostData = z.infer<typeof HostSchema>;

type DataRecord = {
  name: string;
  modelName?: string;
  modelType?: string;
  attributes: Record<string, unknown>;
};
type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning?(msg: string, props?: Record<string, unknown>): void;
  };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  readModelData: (
    model: string,
    spec?: string,
  ) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
  deleteResource: (name: string) => Promise<void>;
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
  _supervisor?: Supervisor;
  /** The host's kernel release, for tests; Deno.osRelease() otherwise. */
  _kernel?: string;
  /** nox-bootstrap's path, for tests. */
  _bootstrapBin?: string;
  /** Where helpers go, for tests; HELPER_PATHS otherwise. */
  _helperDests?: Partial<Record<(typeof HELPERS)[number], string>>;
  /** systemd's unit dir, for tests. */
  _unitDir?: string;
  /** The host move's environment, for tests (see moveEnv). */
  _moveEnv?: Partial<HostMoveEnv>;
};

/** A VM as recorded in data, before checking the host. */
type PlacedVm = {
  name: string;
  type: string;
  state: string;
  vcpus: number;
  memoryMb: number;
  handle: SupervisorHandle;
  keys: HostData["vms"][number]["keys"];
  chVersion: string | null;
  restartRequired: boolean;
  disks: string[];
  /** The VM's own latest record and its keys data, as data has them. */
  record: Record<string, unknown>;
  keysData: Record<string, unknown> | null;
};

async function detectReflink(runner: Runner, dir: string): Promise<boolean> {
  const a = `${dir}/.reflink-probe-${crypto.randomUUID().slice(0, 8)}`;
  const b = `${a}.copy`;
  try {
    await Deno.writeTextFile(a, "probe");
    const r = await runner.run("cp", ["--reflink=always", a, b], {
      allowFailure: true,
    });
    return r.code === 0;
  } finally {
    await Deno.remove(a).catch(() => {});
    await Deno.remove(b).catch(() => {});
  }
}

/** VMs whose latest data places them on `hostname`. */
async function placedVms(ctx: Ctx, hostname: string): Promise<PlacedVm[]> {
  const pred = `(${
    VM_TYPES.map((t) => `modelType == "${t}"`).join(" || ")
  }) && name == "vm" && attributes.host == "${hostname}"`;
  const recs = (await ctx.queryData(pred)) as DataRecord[];
  const keyPred = `(${
    VM_TYPES.map((t) => `modelType == "${t}"`).join(" || ")
  }) && name == "keys"`;
  const keyRecs =
    (await ctx.queryData(keyPred).catch(() => [])) as DataRecord[];
  const keysOf = new Map(
    keyRecs.map((
      r,
    ) => [
      r.modelName,
      r.attributes as
        & { status?: string; lastError?: string | null }
        & Record<string, unknown>,
    ]),
  );
  return recs.map((r) => {
    const a = r.attributes as {
      name?: string;
      state?: string;
      vcpus?: number;
      memoryMb?: number;
      supervisor?: SupervisorHandle;
      chVersion?: string | null;
      restartRequired?: boolean;
      disks?: { path?: string }[];
    };
    const name = a.name ?? r.name;
    return {
      name,
      type: r.modelType ?? "",
      state: a.state ?? "unknown",
      vcpus: a.vcpus ?? 0,
      memoryMb: a.memoryMb ?? 0,
      handle: a.supervisor ?? { kind: "systemd", ref: unitName(name) },
      chVersion: a.chVersion ?? null,
      restartRequired: a.restartRequired === true,
      disks: (a.disks ?? []).map((d) => String(d.path ?? "")).filter(Boolean),
      keys: (() => {
        const k = keysOf.get(r.modelName ?? name) ?? keysOf.get(name);
        return k?.status
          ? { status: k.status, lastError: k.lastError ?? null }
          : null;
      })(),
      record: r.attributes as Record<string, unknown>,
      keysData: keysOf.get(r.modelName ?? name) ?? keysOf.get(name) ?? null,
    };
  }).sort((x, y) => x.name.localeCompare(y.name));
}

const ACTIVE = new Set(["running", "starting", "paused", "stopping"]);

/** Does a recorded VM state disagree with the process state seen on the host? Exported for tests. */
export function isDrift(recorded: string, observed: string): boolean {
  const up = observed === "running" || observed === "starting" ||
    observed === "stopping";
  if (ACTIVE.has(recorded)) return !up;
  if (recorded === "absent") return observed !== "absent";
  return up || (observed === "absent" && recorded !== "unknown");
}

/** Compare recorded VMs with what the supervisor and data dir show. */
export async function checkVms(
  sup: Supervisor,
  vmsDir: string,
  placed: PlacedVm[],
): Promise<{ vms: HostData["vms"]; orphans: HostData["orphans"] }> {
  const vms: HostData["vms"] = [];
  for (const v of placed) {
    const observedState =
      (await sup.status(v.handle).catch(() => ({ state: "unknown" }))).state;
    vms.push({
      name: v.name,
      type: v.type,
      state: v.state,
      observedState,
      drift: isDrift(v.state, observedState),
      vcpus: v.vcpus,
      memoryMb: v.memoryMb,
      keys: v.keys,
      chVersion: v.chVersion,
      restartRequired: v.restartRequired,
      disks: v.disks,
    });
  }
  const known = new Set(placed.map((v) => v.name));
  // A VM part way through a migration, into this host or out of it, isn't an orphan: its record names
  // the host it's leaving until the move finishes.
  const moving = async (name: string) =>
    await pathExists(`${vmsDir}/${name}/${INCOMING_MARKER}`) ||
    await pathExists(`${vmsDir}/${name}/${MIGRATE_DIR}`);
  const orphans: HostData["orphans"] = [];
  for (const name of await sup.list()) {
    if (!known.has(name) && !(await moving(name))) {
      orphans.push({ name, kind: "unit" });
    }
  }
  try {
    for await (const e of Deno.readDir(vmsDir)) {
      // Dot-dirs are vm's own bookkeeping (e.g. .moved, notes of VMs that migrated away), not VMs.
      if (
        e.isDirectory && !e.name.startsWith(".") && !known.has(e.name) &&
        !(await moving(e.name))
      ) orphans.push({ name: e.name, kind: "dir" });
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return { vms, orphans };
}

/** Summarise problems that need attention. Exported for tests. */
export function healthIssues(h: Omit<HostData, "health">): string[] {
  const issues: string[] = [];
  if (!h.capabilities.kvm) issues.push("/dev/kvm is missing");
  if (h.missingTools.length) {
    issues.push(`missing tools: ${h.missingTools.join(", ")}`);
  }
  if (!h.capabilities.cloudHypervisor.usable) {
    issues.push("cloud-hypervisor not usable; run host.install");
  }
  const helpers = h.components.helpers;
  if (helpers?.files["nox-host"] === "missing") {
    issues.push(
      helpers.managedBy
        ? `nox-host isn't installed (${helpers.managedBy} manages the helpers here; update it, or run host.install with a helperSource); VMs can't start without it`
        : "nox-host isn't installed; run host.install (VMs can't start without it)",
    );
  }
  const unsupported = h.components.cloudHypervisor.unsupported;
  if (unsupported) {
    issues.push(
      `cloud-hypervisor ${unsupported.version} needs host kernel ${unsupported.minKernel} or newer; this host runs ${unsupported.kernel}`,
    );
  }
  if (
    h.storage.totalBytes > 0 && h.storage.freeBytes / h.storage.totalBytes < 0.1
  ) {
    issues.push(
      `low storage: ${
        Math.round(h.storage.freeBytes / 2 ** 30)
      } GiB free on ${h.storageDir}`,
    );
  }
  if (h.committed.vcpus > h.capacity.vcpus) {
    issues.push(
      `over its CPU allocation: ${h.committed.vcpus} vCPUs committed, ${h.capacity.vcpus} allowed (${h.settings.overcommit.cpu}× ${h.cpus} cores)`,
    );
  }
  if (h.committed.memoryMb > h.capacity.memoryMb) {
    issues.push(
      `over its memory allocation: ${
        Math.round(h.committed.memoryMb / 1024)
      } GiB committed, ${
        Math.round(h.capacity.memoryMb / 1024)
      } GiB allowed (${h.settings.overcommit.memory}×)`,
    );
  }
  for (const v of h.vms) {
    if (v.drift) {
      issues.push(
        `VM ${v.name}: data says ${v.state}, host shows ${v.observedState}`,
      );
    }
  }
  for (const v of h.vms) {
    if (v.keys?.status === "error") {
      issues.push(
        `VM ${v.name}: SSH keys not applied: ${
          v.keys.lastError ?? "unknown error"
        }`,
      );
    }
  }
  for (const o of h.orphans) {
    issues.push(`orphaned VM ${o.kind} ${o.name} (no VM data)`);
  }
  return issues;
}

/**
 * The helpers' state on this host: the release it keeps, where from, and each
 * file against the checksum it should have. Exported for tests (`paths`).
 */
export async function helperComponent(
  s: HelperSettings,
  arch: ReturnType<typeof hostArch>,
  bootstrapPresent: boolean,
  paths?: Partial<Record<(typeof HELPERS)[number], string>>,
): Promise<NonNullable<HostData["components"]["helpers"]>> {
  const managed = helpersManagedElsewhere(s, bootstrapPresent);
  let expected: Record<string, string> = {};
  let dests: Record<string, string> = {};
  try {
    for (
      const d of helperPlan({
        version: s.helperVersion,
        template: s.helperSource ?? resolveHelperSource("default"),
        arch,
        checksums: s.helperChecksums,
        dests: paths,
      })
    ) {
      expected[d.helper] = d.sha256;
      dests[d.helper] = d.dest;
    }
  } catch {
    // No checksum for some file (a release of one's own without them): every file reads as another build.
    expected = {};
    dests = {};
  }
  const files: Record<string, HelperState> = {};
  for (const h of HELPERS) {
    const sha = await fileSha256(dests[h] ?? paths?.[h] ?? HELPER_DEST[h]);
    files[h] = sha === null
      ? "missing"
      : sha === expected[h]
      ? "pinned"
      : "other";
  }
  return {
    selected: s.helperVersion,
    latest: LATEST_HELPER_VERSION,
    source: s.helperSource,
    customChecksums: s.helperChecksums !== null,
    managedBy: managed ? "nox-bootstrap" : null,
    files,
    updateAvailable: !managed && s.helperChecksums === null &&
      chooseHelpers(s, {}, true).helperVersion !== s.helperVersion,
  };
}

/** Gather host facts. Exported for tests. */
export async function collectHost(
  runner: Runner,
  g: GlobalArgs,
  kernel: string,
  vms: HostData["vms"],
  orphans: HostData["orphans"] = [],
  cfg?: HostConfig,
): Promise<HostData> {
  const L = layout(g.dataDir);
  const settings = cfg ?? await readHostConfig(g.dataDir);
  const mem = Deno.systemMemoryInfo();
  const tools: Record<string, boolean> = {};
  for (const t of REQUIRED_TOOLS) tools[t] = await commandExists(runner, t);
  const missingTools = Object.entries(tools).filter(([, ok]) => !ok).map((
    [t],
  ) => t);

  const arch = hostArch();
  const binary = chPaths(settings.cloudHypervisorVersion).vmm;
  const fwPath = FIRMWARE_RELEASES[settings.firmwareTag]
    ? firmwarePath(arch, settings.firmwareTag)
    : "";
  let chVersion: string | null = null;
  if (await commandExists(runner, binary)) {
    const r = await runner.run(binary, ["--version"], { allowFailure: true });
    chVersion = r.code === 0
      ? (r.stdout.trim().split(/\s+/).pop() ?? null)
      : null;
  }
  const kvm = await kvmPresent(runner);
  const nested = kvm && await nestedKvm(runner);
  const firmware = fwPath !== "" && await pathExists(fwPath);

  const rootExists = await pathExists(L.root);
  const storeExists = await pathExists(settings.storageDir);
  const statDir = storeExists ? settings.storageDir : rootExists ? L.root : "/";
  const mv = (await pathExists(MIGRATE_BIN))
    ? await runner.run(MIGRATE_BIN, ["version"], { allowFailure: true })
    : null;
  const migrateVersion = mv && mv.code === 0
    ? mv.stdout.trim() || "unknown"
    : null;
  const bv = (await pathExists(BOOTSTRAP_BIN))
    ? await runner.run(BOOTSTRAP_BIN, ["version"], { allowFailure: true })
    : null;
  const bootstrapVersion = bv && bv.code === 0
    ? bv.stdout.trim() || "unknown"
    : null;
  const hv = (await pathExists(HOST_BIN))
    ? await runner.run(HOST_BIN, ["version"], { allowFailure: true })
    : null;
  const noxHostVersion = hv && hv.code === 0
    ? hv.stdout.trim() || "unknown"
    : null;
  const scriptUnits = await unitsOnScripts();
  const guestSha = await fileSha256(GUEST_AGENT);
  const fsType = (await runner.run("stat", ["-f", "-c", "%T", statDir])).stdout
    .trim();
  const df = (await runner.run("df", ["-B1", "--output=size,avail", statDir]))
    .stdout.trim().split("\n").pop()!
    .trim().split(/\s+/).map(Number);
  const reflink = storeExists
    ? await detectReflink(runner, settings.storageDir)
    : false;
  const chInstalled = await installedVersions("cloud-hypervisor");
  const ch = chComponent(kernel, settings.cloudHypervisorVersion);
  const fwInstalled = await installedVersions("firmware");
  const helpers = await helperComponent(
    settings,
    arch,
    await pathExists(BOOTSTRAP_BIN),
  );

  const active = vms.filter((v) => ACTIVE.has(v.state));
  const host: Omit<HostData, "health"> = {
    hostname: Deno.hostname(),
    kernel,
    arch: Deno.build.arch,
    cpus: navigator.hardwareConcurrency,
    // Read with cat, like the other facts here (the worker may not let the extension read /proc).
    cpu: cpuInfo(
      (await runner.run("cat", ["/proc/cpuinfo"], { allowFailure: true }))
        .stdout,
    ),
    memoryBytes: mem.total,
    memoryAvailableBytes: mem.available,
    dataDir: L.root,
    storageDir: settings.storageDir,
    settings,
    storage: { fsType, totalBytes: df[0] ?? 0, freeBytes: df[1] ?? 0, reflink },
    tools,
    missingTools,
    capabilities: {
      kvm,
      nested,
      migration: { version: migrateVersion },
      bootstrap: { version: bootstrapVersion },
      noxHost: { version: noxHostVersion, scriptUnits },
      guestAgent: { sha256: guestSha },
      cloudHypervisor: {
        version: chVersion,
        binary,
        firmwarePath: fwPath,
        firmware,
        usable: kvm && firmware && chVersion !== null,
      },
    },
    components: {
      cloudHypervisor: {
        selected: settings.cloudHypervisorVersion,
        latest: ch.latest,
        installed: chInstalled,
        updateAvailable: ch.updateAvailable,
        ...(ch.heldBack ? { heldBack: ch.heldBack } : {}),
        ...(ch.unsupported ? { unsupported: ch.unsupported } : {}),
      },
      firmware: {
        selected: settings.firmwareTag,
        latest: LATEST_FW_TAG,
        installed: fwInstalled,
        updateAvailable: settings.firmwareTag !== LATEST_FW_TAG,
      },
      helpers,
    },
    ready: kvm && missingTools.length === 0 && rootExists && storeExists,
    worker: g.worker ?? Deno.hostname(),
    vms,
    orphans,
    committed: {
      vcpus: active.reduce((n, v) => n + v.vcpus, 0),
      memoryMb: active.reduce((n, v) => n + v.memoryMb, 0),
    },
    capacity: effectiveCapacity(
      navigator.hardwareConcurrency,
      mem.total,
      settings.overcommit,
    ),
    syncedAt: new Date().toISOString(),
  };
  const issues = healthIssues(host);
  return { ...host, health: { ok: issues.length === 0, issues } };
}

const InstallArgs = z.object({
  packages: z.boolean().default(true).describe(
    "Install missing OS packages (Debian/Ubuntu)",
  ),
  cloudHypervisor: z.boolean().default(true).describe(
    "Install the host's selected cloud-hypervisor + firmware (see upgrade for newer ones)",
  ),
  helpers: z.boolean().default(true).describe(
    "Install the host's helper release (nox-host, nox-migrate, nox-agent), checksums verified. Skipped on a host nox-bootstrap manages (optional nox interop) unless a helperSource is chosen",
  ),
}).extend(HelperArgsShape());
type InstallArgs = z.infer<typeof InstallArgs>;

/** The helper source arguments install and upgrade share (empty: the host's current choice). */
function HelperArgsShape() {
  return {
    helperSource: z.string().default("").describe(
      "Where the helpers come from, kept for later installs and upgrades: 'default' (the public release), 'nox:<nox UI URL>' (optional, where nox is in use: a nox UI's mirror; its console agent's CA is trusted), or a URL template with {version}, {helper} (nox-host…), {kind} (host/migrate/guest) and {arch} (x86_64/aarch64). Empty: unchanged",
    ),
    helperChecksums: HelperChecksumsSchema.nullish().describe(
      "SHA-256 per file for builds of one's own, keyed <helper>-linux-<arch> (e.g. nox-host-linux-x86_64); kept for later installs. Empty: unchanged (vm's pins unless set before)",
    ),
    helperVersion: z.string().default("").describe(
      "Helper release to install ({version} in the template); needs helperChecksums unless vm pins it. Empty: the host's (install) or the newest pin (upgrade)",
    ),
    helperCaCert: z.string().default("").describe(
      "PEM of a private CA the helper source's certificate is signed by; kept for later installs. Empty: unchanged ('default' as helperSource clears it). With nox (optional), a nox: source on a host running nox's console agent trusts that agent's CA without it",
    ),
  };
}

const ConfigureArgs = z.object({
  storageDir: z.string().nullish().describe(
    "Where new VM disks (<dir>/volumes) and base images (<dir>/images) go. Existing VMs stay where they are. Empty: unchanged.",
  ),
  cpuOvercommit: z.number().nullish().describe(
    "vCPUs per physical core VMs may be given (e.g. 1.5). 0 or empty: unchanged.",
  ),
  memoryOvercommit: z.number().nullish().describe(
    "Guest memory per byte of host memory (e.g. 1, or 0.9 for host headroom). 0 or empty: unchanged.",
  ),
});
type ConfigureArgs = z.infer<typeof ConfigureArgs>;

const UpgradeArgs = z.object({
  packages: z.boolean().default(true).describe(
    "Also install missing OS packages",
  ),
}).extend(HelperArgsShape());
type UpgradeArgs = z.infer<typeof UpgradeArgs>;

const ConsoleAgentArgs = z.object({
  url: z.string().url().describe(
    "URL of the nox UI the agent dials (it also serves the agent binary)",
  ),
  enrollToken: z.string().min(16).meta({ sensitive: true }).describe(
    "One-time enrollment token from the nox UI",
  ),
  caCert: z.string().default("").describe(
    "PEM of the CA for the UI's certificate (empty when publicly trusted)",
  ),
  allow: z.array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/)).default(
    [],
  )
    .describe(
      "VM subnets the agent may relay SSH to, besides the VMs it finds routed on this host's VM bridges (may be empty)",
    ),
});
type ConsoleAgentArgs = z.infer<typeof ConsoleAgentArgs>;

/** Provision the host. Returns a human-readable list of what changed. */
async function provision(
  ctx: Ctx,
  runner: Runner,
  args: InstallArgs,
  versions?: { ch: string; fw: string },
): Promise<string[]> {
  const g = ctx.globalArgs;
  // Settle the helpers first, so a release without checksums is refused before anything changes.
  const helpers = args.helpers
    ? await prepareHelpers(ctx, runner, args, !!versions)
    : null;
  const changed: string[] = [];
  const L = layout(g.dataDir);
  const cfg = await readHostConfig(g.dataDir);
  const S = layout(cfg.storageDir);
  for (
    const d of [L.root, L.images, L.volumes, L.networks, S.images, S.volumes]
  ) {
    await Deno.mkdir(d, { recursive: true, mode: 0o755 });
  }
  await Deno.mkdir(L.vms, { recursive: true, mode: 0o700 });
  // VMs' NAT and overlay network routing need forwarding, from boot (not only once a network's unit runs).
  const sysctl =
    "# Managed by @ehazlett/vm — VM networks route through this host.\nnet.ipv4.ip_forward = 1\n";
  const sysctlFile = ctx._moveEnv?.sysctl?.to ?? SYSCTL_FILE;
  if (await writeIfChanged(sysctlFile, sysctl, 0o644)) {
    changed.push(sysctlFile);
  }
  await runner.run("sysctl", ["-qw", "net.ipv4.ip_forward=1"], {
    allowFailure: true,
  });
  if (args.packages) {
    const pkgs = await ensurePackages(runner, REQUIRED_TOOLS);
    if (pkgs.length) changed.push(`packages: ${pkgs.join(" ")}`);
  }
  if (args.cloudHypervisor) {
    changed.push(
      ...await installComponents(
        runner,
        versions?.ch ?? cfg.cloudHypervisorVersion,
        versions?.fw ?? cfg.firmwareTag,
      ),
    );
  }
  if (helpers) changed.push(...await helpers());
  return changed;
}

/**
 * Plan the host's helper release (or, on upgrade, the newest pin) from its
 * chosen source; refuses a release with no checksum for some file. The
 * returned step puts every file in place, verified, and keeps the choice in
 * host.json. On a host nox-bootstrap manages (optional nox interop), without
 * a chosen source, it leaves them to nox-bootstrap. The step returns what changed.
 */
async function prepareHelpers(
  ctx: Ctx,
  runner: Runner,
  args: HelperArgs,
  upgrade: boolean,
): Promise<() => Promise<string[]>> {
  const cfg = await readHostConfig(ctx.globalArgs.dataDir);
  const next = chooseHelpers(cfg, args, upgrade);
  const managed = helpersManagedElsewhere(
    next,
    await pathExists(ctx._bootstrapBin ?? BOOTSTRAP_BIN),
  );
  const template = next.helperSource ?? resolveHelperSource("default");
  const plan = managed ? [] : helperPlan({
    version: next.helperVersion,
    template,
    arch: hostArch(),
    checksums: next.helperChecksums,
    dests: ctx._helperDests,
  });
  return async () => {
    const changed: string[] = [];
    if (managed) {
      ctx.logger.info(
        "Helpers: nox-bootstrap manages nox-host, nox-migrate and nox-agent on this host (bootstrapUpdate); pass helperSource to install them from a release instead",
      );
    } else {
      changed.push(
        ...await installHelpers(
          runner,
          plan,
          await helperCaFile(ctx.globalArgs.dataDir, next, template),
        ),
      );
    }
    await keepHelperChoice(ctx, next);
    return changed;
  };
}

/**
 * The CA file curl trusts for the helper source: the host's helperCaCert
 * (written beside host.json), or, for a nox UI mirror (optional), the CA
 * nox's console agent trusts; null when the source is publicly trusted.
 */
async function helperCaFile(
  dataDir: string,
  s: HelperSettings,
  template: string,
): Promise<string | null> {
  if (s.helperCaCert) {
    const path = `${layout(dataDir).root}/helpers-ca.crt`;
    await writeIfChanged(path, s.helperCaCert, 0o644);
    return path;
  }
  const agent = await agentSource();
  return agent && originOf(agent.url) === originOf(template)
    ? agent.caFile
    : null;
}

/** Record the helper settings in host.json when they changed. */
async function keepHelperChoice(ctx: Ctx, next: HelperSettings): Promise<void> {
  const cfg = await readHostConfig(ctx.globalArgs.dataDir);
  if (
    next.helperVersion !== cfg.helperVersion ||
    next.helperSource !== cfg.helperSource ||
    JSON.stringify(next.helperChecksums) !==
      JSON.stringify(cfg.helperChecksums) ||
    next.helperCaCert !== cfg.helperCaCert
  ) {
    await writeHostConfig(ctx.globalArgs.dataDir, { ...cfg, ...next });
    if (next.helperVersion !== cfg.helperVersion) {
      ctx.logger.info("Selected helpers {from} -> {to}", {
        from: cfg.helperVersion,
        to: next.helperVersion,
      });
    }
  }
}

/** Put a cloud-hypervisor release and firmware build in place (verified); returns what changed. */
async function installComponents(
  runner: Runner,
  ch: string,
  fwTag: string,
): Promise<string[]> {
  const release = CLOUD_HYPERVISOR[ch];
  if (!release) {
    throw new Error(
      `unknown cloud-hypervisor version ${ch}; known: ${
        Object.keys(CLOUD_HYPERVISOR).join(", ")
      }`,
    );
  }
  const fwRel = FIRMWARE_RELEASES[fwTag];
  if (!fwRel) {
    throw new Error(
      `unknown firmware ${fwTag}; known: ${
        Object.keys(FIRMWARE_RELEASES).join(", ")
      }`,
    );
  }
  const changed: string[] = [];
  const arch = hostArch();
  const p = chPaths(ch);
  if (await ensureArtifact(runner, release[arch].vmm, p.vmm, 0o755)) {
    changed.push(p.vmm);
  }
  if (await ensureArtifact(runner, release[arch].remote, p.remote, 0o755)) {
    changed.push(p.remote);
  }
  const fw = firmwarePath(arch, fwTag);
  if (await ensureArtifact(runner, fwRel[arch], fw, 0o644)) changed.push(fw);
  return changed;
}

/**
 * What a host still needs: its selected versions plus every version a VM
 * config on it uses (configs from before versions were recorded ran the
 * defaults; an override binary or firmware pins nothing). Exported for tests.
 */
export function inUse(
  selected: { ch: string; fw: string },
  configs: { chVersion?: string | null; firmwareTag?: string | null }[],
): { ch: Set<string>; fw: Set<string> } {
  const ch = new Set([selected.ch]), fw = new Set([selected.fw]);
  for (const c of configs) {
    if (c.chVersion !== null) ch.add(c.chVersion ?? DEFAULT_CH_VERSION);
    if (c.firmwareTag !== null) fw.add(c.firmwareTag ?? DEFAULT_FW_TAG);
  }
  return { ch, fw };
}

/** Remove cloud-hypervisor versions and firmware builds nothing on the host uses; returns what went (or would). */
async function pruneComponents(ctx: Ctx, dryRun: boolean): Promise<string[]> {
  const cfg = await readHostConfig(ctx.globalArgs.dataDir);
  const configs: { chVersion?: string | null; firmwareTag?: string | null }[] =
    [];
  const vmsDir = layout(ctx.globalArgs.dataDir).vms;
  try {
    for await (const e of Deno.readDir(vmsDir)) {
      if (!e.isDirectory) continue;
      try {
        configs.push(
          JSON.parse(
            await Deno.readTextFile(`${vmsDir}/${e.name}/vm-config.json`),
          ),
        );
      } catch (err) {
        // A VM dir without a readable config: don't guess what it needs, keep everything.
        if (!(err instanceof Deno.errors.NotFound)) {
          throw new Error(
            `can't read ${vmsDir}/${e.name}/vm-config.json; not pruning`,
          );
        }
      }
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  const keep = inUse(
    { ch: cfg.cloudHypervisorVersion, fw: cfg.firmwareTag },
    configs,
  );
  const gone: string[] = [];
  for (
    const [kind, set] of [["cloud-hypervisor", keep.ch], [
      "firmware",
      keep.fw,
    ]] as const
  ) {
    for (const v of await installedVersions(kind)) {
      if (set.has(v)) continue;
      const dir = `${ARTIFACT_ROOT}/${kind}/${v}`;
      if (!dryRun) await Deno.remove(dir, { recursive: true });
      gone.push(`${kind} ${v}`);
    }
  }
  return gone;
}

/** Make the storage dir and check it can hold VM files. */
async function prepareStorage(runner: Runner, dir: string): Promise<void> {
  const S = layout(dir);
  for (const d of [S.images, S.volumes]) {
    await Deno.mkdir(d, { recursive: true, mode: 0o755 });
  }
  const probe = `${S.volumes}/.vm-write-probe-${
    crypto.randomUUID().slice(0, 8)
  }`;
  try {
    await Deno.writeTextFile(probe, "probe");
  } catch (err) {
    throw new Error(`can't write to ${S.volumes}: ${(err as Error).message}`);
  } finally {
    await Deno.remove(probe).catch(() => {});
  }
  // Sparse disk files need a filesystem that supports them; refuse obviously wrong ones.
  const fs = (await runner.run("stat", ["-f", "-c", "%T", dir])).stdout.trim();
  if (
    ["tmpfs", "ramfs", "proc", "sysfs", "nfs", "cifs", "smb2", "fuseblk"]
      .includes(fs)
  ) {
    throw new Error(
      `${dir} is on ${fs}; VM disks need a local filesystem (ext4, xfs, btrfs…)`,
    );
  }
}

/** What the host move works with (tests replace parts of it). */
function moveEnv(ctx: Ctx, runner: Runner): HostMoveEnv {
  const unitDir = ctx._unitDir ?? "/etc/systemd/system";
  return {
    runner,
    dataDir: ctx.globalArgs.dataDir,
    networksDir: () => layout(ctx.globalArgs.dataDir).networks,
    hostBin: HOST_BIN,
    hostCanNat: () => hostCan(runner, "nat", ["up", "down", "check"]),
    supervisor: new SystemdSupervisor(runner, unitDir),
    unitDir,
    sysctl: { from: OLD_SYSCTL_FILE, to: SYSCTL_FILE },
    ...ctx._moveEnv,
  };
}

/** Host data's layout: which names the host is on, and what install would still move. */
export async function hostLayout(
  env: HostMoveEnv,
  optDir = OPT_DIR,
): Promise<NonNullable<HostData["layout"]>> {
  const { pending, staged } = await hostMovePlan(env);
  return {
    names: !pending.length
      ? "vm"
      : (await pathExists(optDir))
      ? "partial"
      : "nox",
    pending,
    staged,
  };
}

/**
 * Move the host off its old names around provisioning (see hostmove.ts): its
 * dirs first, then, with the helpers in place, its networks and VM units.
 */
async function installMoving(
  ctx: Ctx,
  runner: Runner,
  args: InstallArgs,
  versions?: { ch: string; fw: string },
): Promise<string[]> {
  const env = moveEnv(ctx, runner);
  const dirs = await moveHostDirs(env);
  const changed = [...dirs.moved];
  changed.push(...await provision(ctx, runner, args, versions));
  const rest = await moveHostRest(env);
  changed.push(...rest.moved);
  // A storageDir that is a moved dir's old path (the old default): its new one (the old path still reaches it).
  const cfg = await readHostConfig(ctx.globalArgs.dataDir);
  const store = await movedPath(
    cfg.storageDir,
    env.dirs ?? dirMoves(env.dataDir),
  );
  if (store) {
    await writeHostConfig(ctx.globalArgs.dataDir, {
      ...cfg,
      storageDir: store,
    });
    changed.push(`storageDir ${cfg.storageDir} → ${store}`);
  }
  for (const w of [...dirs.warnings, ...rest.warnings]) {
    ctx.logger.info("Move: {w}", { w });
  }
  return changed;
}

async function run(ctx: Ctx, install: InstallArgs | null) {
  await requireHypervisorHost();
  const runner = ctx._runner ?? denoRunner;
  if (install) {
    const changed = await installMoving(ctx, runner, install);
    ctx.logger.info("Installed: {changed}", {
      changed: changed.join("; ") || "nothing (already up to date)",
    });
  }
  const sup = ctx._supervisor ?? supervisorFor("systemd", runner);
  const { vms, orphans } = await checkVms(
    sup,
    layout(ctx.globalArgs.dataDir).vms,
    await placedVms(ctx, Deno.hostname()),
  );
  const data = {
    ...(await collectHost(
      runner,
      ctx.globalArgs,
      ctx._kernel ?? Deno.osRelease(),
      vms,
      orphans,
    )),
    layout: await hostLayout(moveEnv(ctx, runner)),
  };
  for (const issue of data.health.issues) {
    ctx.logger.info("Issue: {issue}", { issue });
  }
  if (data.layout.pending.length) {
    ctx.logger.info(
      "Not on vm's names yet ({names}); install moves: {pending}",
      {
        names: data.layout.names,
        pending: data.layout.pending.join("; "),
      },
    );
  }
  ctx.logger.info(
    "Host {hostname}: ready={ready} missing={missing} cloud-hypervisor={ch}",
    {
      hostname: data.hostname,
      ready: data.ready,
      missing: data.missingTools.join(",") || "none",
      ch: data.capabilities.cloudHypervisor.version ?? "absent",
    },
  );
  return { dataHandles: [await ctx.writeResource("host", "host", data)] };
}

/** How many VMs check observes at once. */
const CHECK_PARALLEL = 8;

/**
 * Look at every VM placed on this host, in one dispatch: record each one's
 * status (process, VMM, config, nox-agent; staging the host's agent build like
 * a VM's sync) in this host's data as vm-<name>, only when it changed (or as a
 * heartbeat), work out which need a key sync, and refresh the host's facts.
 * Status records of VMs no longer here go.
 */
async function check(ctx: Ctx) {
  await requireHypervisorHost();
  const runner = ctx._runner ?? denoRunner;
  const sup = ctx._supervisor ?? supervisorFor("systemd", runner);
  const L = layout(ctx.globalArgs.dataDir);
  const placed = await placedVms(ctx, Deno.hostname());
  const guestAgent = (await pathExists(GUEST_AGENT)) ? GUEST_AGENT : null;
  const observed = new Map<string, VmData>();
  const keysDueList: string[] = [];
  const writes: Array<{ name: string; data: VmData }> = [];
  const todo = [...placed];
  const one = async (v: PlacedVm) => {
    const dir = L.vmDir(v.name);
    const mine = VmSchema.safeParse(await ctx.readResource(`vm-${v.name}`));
    const rec = VmSchema.safeParse(v.record);
    const prevStatus = mine.success ? mine.data : null;
    const prevRecord = rec.success ? rec.data : null;
    // Whichever is newer: a VM method (start, stop) may have written after the last check.
    const prev = prevStatus && prevRecord
      ? (prevStatus.syncedAt >= prevRecord.syncedAt ? prevStatus : prevRecord)
      : prevStatus ?? prevRecord;
    try {
      const data = await observeVm({
        name: v.name,
        dir,
        vcpus: v.vcpus,
        memoryMb: v.memoryMb,
        prev,
        h: v.handle,
        sup,
      });
      data.agent = data.state === "running" && data.vsockSocket
        ? await agentCheckAndStage(
          data.vsockSocket,
          guestAgent,
          (msg, props) => ctx.logger.info(msg, props),
        )
        : prev?.agent ?? null;
      observed.set(v.name, data);
      if (
        worthWriting(
          prevStatus as Record<string, unknown> | null,
          data as unknown as Record<string, unknown>,
          ["syncedAt"],
          "syncedAt",
        )
      ) writes.push({ name: `vm-${v.name}`, data });
      // What the guest has, through its nox-agent (no login): a sync only when that or the wanted keys changed.
      const sock = data.vsockSocket;
      const readGuest = async (user: string) => {
        if (!sock || !data.agent) return undefined;
        const home = await agentHomeOf(sock, user);
        return home
          ? await agentGetFile(sock, `${home}/.ssh/authorized_keys`)
          : undefined;
      };
      if (
        data.state === "running" &&
        (await keysDueByChange(
          await readText(`${dir}/${CONSOLE_PUB}`),
          v.keysData,
          readGuest,
        ))
      ) keysDueList.push(v.name);
    } catch (err) {
      ctx.logger.info("{vm}: couldn't check it: {err}", {
        vm: v.name,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CHECK_PARALLEL, todo.length) }, async () => {
      for (let v = todo.shift(); v; v = todo.shift()) await one(v);
    }),
  );
  const handles = [];
  for (const w of writes) {
    handles.push(
      await ctx.writeResource(
        "vmstatus",
        w.name,
        w.data as unknown as Record<string, unknown>,
      ),
    );
  }
  // VMs that left (deleted, migrated): their status here goes.
  const here = new Set(placed.map((v) => `vm-${v.name}`));
  for (
    const r of await ctx.readModelData(ctx.definition.name, "vmstatus").catch(
      () => [],
    )
  ) {
    if (!here.has(r.name)) await ctx.deleteResource(r.name).catch(() => {});
  }
  // The host's facts, with each VM's state as just seen.
  const now = placed.map((v) => ({
    ...v,
    state: observed.get(v.name)?.state ?? v.state,
    restartRequired: observed.get(v.name)?.restartRequired ?? v.restartRequired,
  }));
  const { vms, orphans } = await checkVms(sup, L.vms, now);
  const worker = ctx.globalArgs.worker ??
    ctx.definition.name.replace(/^host-/, "");
  const rz = await overlayDue(ctx, runner, worker);
  const lbs = await lbsDueHere(ctx, observed);
  const data = {
    ...(await collectHost(
      runner,
      ctx.globalArgs,
      ctx._kernel ?? Deno.osRelease(),
      vms,
      orphans,
    )),
    keysDue: keysDueList.sort(),
    overlayDue: rz,
    lbsDue: lbs,
    layout: await hostLayout(moveEnv(ctx, runner)),
  };
  for (const issue of data.health.issues) {
    ctx.logger.info("Issue: {issue}", { issue });
  }
  ctx.logger.info(
    "Host {hostname}: {n} VM(s) checked, {w} changed, {k} need a key sync, {r} network status(es) and {l} load balancer status(es) to refresh",
    {
      hostname: data.hostname,
      n: observed.size,
      w: writes.length,
      k: keysDueList.length,
      r: rz.length,
      l: lbs.length,
    },
  );
  handles.push(await ctx.writeResource("host", "host", data));
  return { dataHandles: handles };
}

/**
 * This host's overlay memberships whose record is out of date: its links, WireGuard handshakes and DNS
 * units read once for all of them, against what each member record (which names them) says.
 */
async function overlayDue(
  ctx: Ctx,
  runner: Runner,
  worker: string,
): Promise<string[]> {
  const recs =
    (await ctx.queryData(`modelType == "${MEMBER_TYPE}" && name == "member"`)
      .catch(() => [])) as DataRecord[];
  const members = recs.map((r) => r.attributes as unknown as MemberLike).filter(
    (m) => m && typeof m.network === "string",
  );
  const mine = members.filter((m) => m.worker === worker);
  if (!mine.length) return [];
  const units = [
    ...new Set(mine.flatMap((m) => (m.ifaces ? [m.ifaces.dnsUnit] : []))),
  ];
  const active = new Set<string>();
  if (units.length) {
    const out = (await runner.run("systemctl", ["is-active", ...units], {
      allowFailure: true,
    })).stdout.split("\n");
    units.forEach((u, i) => out[i]?.trim() === "active" && active.add(u));
  }
  return dueNetworks(worker, members, {
    links: parseLinks(
      (await runner.run("ip", ["-o", "link", "show"], { allowFailure: true }))
        .stdout,
    ),
    handshakes: parseWgAllDump(
      (await runner.run("wg", ["show", "all", "dump"], { allowFailure: true }))
        .stdout,
    ),
    activeUnits: active,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
}

/** Load balancers whose VM runs here and whose gateway reports something their record doesn't say. */
async function lbsDueHere(
  ctx: Ctx,
  observed: Map<string, VmData>,
): Promise<string[]> {
  const recs =
    (await ctx.queryData(`modelType == "${LB_TYPE}" && name == "state"`).catch(
      () => [],
    )) as DataRecord[];
  const due: string[] = [];
  for (const r of recs) {
    const rec = r.attributes as unknown as LbStateLike;
    const vm = rec && observed.get(rec.vm);
    if (!vm || vm.state !== "running" || !vm.vsockSocket) continue;
    if (lbStatusChanged(rec, await gatewayStatus(vm.vsockSocket))) {
      due.push(rec.name);
    }
  }
  return due.sort();
}

/** Host behavior definition. */
/**
 * The units on this host still running the shell scripts from before nox-host:
 * a VM whose drop-in runs run.sh, a NAT network with its scripts drop-in, a
 * overlay network whose unit runs up.sh. Host update moves each to nox-host
 * in place. Exported for tests.
 */
export async function unitsOnScripts(
  unitDir = "/etc/systemd/system",
): Promise<string[]> {
  const out: string[] = [];
  const read = (p: string) => Deno.readTextFile(p).catch(() => "");
  try {
    for await (const e of Deno.readDir(unitDir)) {
      const vm = e.name.match(/^((?:nox-)?vm@.+\.service)\.d$/);
      if (
        vm &&
        /^ExecStart=\S*\/run\.sh$/m.test(
          await read(`${unitDir}/${e.name}/10-launch.conf`),
        )
      ) out.push(vm[1]);
      const net = e.name.match(/^((?:nox|vm)-net@.+\.service)\.d$/);
      if (
        net &&
        /^ExecStart=\S*\/up\.sh$/m.test(
          await read(`${unitDir}/${e.name}/10-scripts.conf`),
        )
      ) out.push(net[1]);
      if (
        /^rhizome-.+\.service$/.test(e.name) &&
        /^ExecStart=\S*\/up\.sh$/m.test(await read(`${unitDir}/${e.name}`))
      ) out.push(e.name);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return out.sort();
}

export const behavior = {
  type: "@ehazlett/vm/host",
  version: "2026.12.12.2",
  // One entry per version bump; the last must equal `version`.
  upgrades: [
    {
      toVersion: "2026.11.04.1",
      description:
        "Drop cloudHypervisorBinary (replaced by cloudHypervisorVersion, which has a default); other changes only added arguments with defaults",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const { cloudHypervisorBinary: _, ...rest } = old;
        return rest;
      },
    },
    {
      toVersion: "2026.11.04.2",
      description: "Adds the installConsoleAgent method; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.3",
      description:
        "cloud-hypervisor/firmware versions and the storage path move to the host's host.json (configure, upgrade); drop the version and override arguments",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const {
          cloudHypervisorVersion: _v,
          cloudHypervisorBinary: _b,
          cloudHypervisorFirmware: _f,
          ...rest
        } = old;
        return rest;
      },
    },
    {
      toVersion: "2026.11.04.4",
      description:
        "installConsoleAgent also fetches nox-agent (the in-guest agent) for new VMs; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.5",
      description:
        "configure also sets CPU/memory oversubscription ratios (host data gains capacity); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.6",
      description:
        "Adds the prune method (removes unused cloud-hypervisor/firmware); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.1",
      description:
        "Host data reports nox-migrate (live migration); dot-dirs in vms/ aren't orphans; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description:
        "bootstrapUpdate and bootstrapLeave (nox-bootstrap); host data reports its version; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.3",
      description:
        "installConsoleAgent's allow list may be empty (the agent relays to VMs it finds routed here); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.4",
      description:
        "install turns on IP forwarding persistently (/etc/sysctl.d/90-nox.conf); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.5",
      description:
        "installConsoleAgent also fetches nox-gateway (run only where the gateway behavior installs it); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description:
        "Host data reports the SHA-256 of its nox-agent copy, so the UI can tell when it's behind; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "bootstrapUpdate on a host without nox-bootstrap says to run nox-bootstrap adopt; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.2",
      description:
        "Host data reports nox-host's version (capabilities.noxHost); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.3",
      description:
        "bootstrapUpdate runs nox-bootstrap update again when the first replaced nox-bootstrap (so a new component list, e.g. nox-host, applies at once); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "Host data reports units still on the old shell scripts (capabilities.noxHost.scriptUnits); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.2",
      description:
        "Adds check (every VM on the host in one dispatch; their status as vmstatus vm-<name> resources) and host data keysDue; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/host; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.14.1",
      description:
        "check also lists overlay memberships (overlayDue) and load balancers (lbsDue) whose records are out of date, so their status steps run only then; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.15.1",
      description:
        "Host data's rhizomeDue is overlayDue (overlay networks were rhizome networks); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const { rhizomeDue, ...rest } = old as Record<string, unknown> & {
          rhizomeDue?: unknown;
        };
        return rhizomeDue === undefined || "overlayDue" in rest
          ? rest
          : { ...rest, overlayDue: rhizomeDue };
      },
    },
    {
      toVersion: "2026.11.15.2",
      description:
        "check lists a VM in keysDue when its keys changed or the guest's authorized_keys (read through nox-agent) lost the managed section, not hourly; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.17.1",
      description:
        "A VM part way through a migration (into or out of the host) isn't reported as an orphaned unit or dir; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.17.2",
      description:
        "Host data reports nested KVM support (capabilities.nested); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.07.1",
      description:
        "cloud-hypervisor v55.0 needs a 6.8+ host kernel: components.cloudHypervisor.latest is now the newest pin this host's kernel can run (what upgrade installs), and host data reports heldBack (the newest pin, when the kernel is too old for it) and unsupported (the selected version, when the kernel is too old for it, also a health issue); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "Host-side names without nox: /var/lib/vm, /opt/vm (helpers keep their names: /opt/vm/nox-host/nox-host…), /etc/sysctl.d/90-vm.conf, units vm@<vm> and vm-net@<net>, bridge vm0, nft vm_<net>. install and upgrade move a host off the old ones in place: /var/lib/nox and /opt/nox are renamed and stay as symlinks (a data dir that is a mount point stays, and /var/lib/vm links to it), each NAT network moves live (bridge renamed with nox0 kept as an altname, table swapped in one nft transaction, unit switched without its stop), a stopped VM's unit moves to vm@ and a running VM's at its next start or boot (its start at boot moves now), and a storageDir of /var/lib/nox becomes /var/lib/vm; each step is undone if it fails. Host data gains layout (names: vm/nox/partial; pending: what install would still move), reported by sync and check before and after. dataDir defaults to /var/lib/vm (/var/lib/nox on a host not moved yet); an explicit dataDir is kept. Run install (or upgrade) on each host after upgrading; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.2",
      description:
        "layout.staged: running VMs whose unit move waits for their next start (nox-vm@ still running, vm@ in place) are listed there, not in pending, since install has nothing left to do for them; a host whose only remaining moves are such VMs reports names vm. Arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    host: {
      description:
        "Host capacity, storage, tooling, capabilities and placed VMs",
      schema: HostSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    vmstatus: {
      description:
        "A VM on this host as check last saw it (instance vm-<name>); newer than the VM's own record when it is",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    check: {
      description:
        "Check every VM on this host in one go (state, config, nox-agent; recorded here as vm-<name>, only when changed), list those needing a key sync (keysDue), the overlay memberships and load balancers here whose records are out of date (overlayDue, lbsDue), and refresh the host's facts. check-hosts runs it each minute.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) =>
        await check(ctx),
    },
    configure: {
      description:
        "Change the host's settings: where new VM disks and base images go (created and checked; existing VMs stay put) and its CPU/memory oversubscription ratios. Unset arguments are left as they are.",
      arguments: ConfigureArgs,
      execute: async (args: ConfigureArgs, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const cfg = await readHostConfig(ctx.globalArgs.dataDir);
        const next = { ...cfg, overcommit: { ...cfg.overcommit } };
        if (args.storageDir) {
          const dir = checkStorageDir(args.storageDir);
          await prepareStorage(runner, dir);
          if (cfg.storageDir !== dir) {
            next.storageDir = dir;
            ctx.logger.info(
              "Storage for new VMs: {from} -> {to}; existing VMs stay where they are",
              { from: cfg.storageDir, to: dir },
            );
          }
        }
        if (args.cpuOvercommit) {
          next.overcommit.cpu = checkRatio("cpu", args.cpuOvercommit);
        }
        if (args.memoryOvercommit) {
          next.overcommit.memory = checkRatio("memory", args.memoryOvercommit);
        }
        for (const k of ["cpu", "memory"] as const) {
          if (next.overcommit[k] !== cfg.overcommit[k]) {
            ctx.logger.info("{k} oversubscription: {from}x -> {to}x", {
              k,
              from: cfg.overcommit[k],
              to: next.overcommit[k],
            });
          }
        }
        if (JSON.stringify(next) !== JSON.stringify(cfg)) {
          await writeHostConfig(ctx.globalArgs.dataDir, next);
        } else ctx.logger.info("Nothing to change");
        return await run(ctx, null);
      },
    },
    upgrade: {
      description:
        "Install the newest cloud-hypervisor this host's kernel can run and the newest firmware vm has pinned (next to the current ones) and select them for new and re-applied VM configs. Never selects an older cloud-hypervisor. Running VMs keep their binary until restarted.",
      arguments: UpgradeArgs,
      execute: async (args: UpgradeArgs, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const cfg = await readHostConfig(ctx.globalArgs.dataDir);
        const kernel = ctx._kernel ?? Deno.osRelease();
        const ch = chComponent(kernel, cfg.cloudHypervisorVersion);
        if (ch.heldBack) {
          ctx.logger.info(
            "Held back: cloud-hypervisor {version} needs host kernel {minKernel} or newer; this host runs {kernel}",
            { ...ch.heldBack },
          );
        }
        if (ch.unsupported) {
          ctx.logger.info(
            "Unsupported: the selected cloud-hypervisor {version} needs host kernel {minKernel} or newer; this host runs {kernel}",
            { ...ch.unsupported },
          );
        }
        const changed = await installMoving(ctx, runner, {
          packages: args.packages,
          cloudHypervisor: true,
          helpers: true,
          helperSource: args.helperSource,
          helperChecksums: args.helperChecksums,
          helperVersion: args.helperVersion,
          helperCaCert: args.helperCaCert,
        }, {
          ch: ch.target,
          fw: LATEST_FW_TAG,
        });
        ctx.logger.info("Installed: {changed}", {
          changed: changed.join("; ") || "nothing (already present)",
        });
        if (
          ch.target !== cfg.cloudHypervisorVersion ||
          cfg.firmwareTag !== LATEST_FW_TAG
        ) {
          // Re-read: installing the helpers may have changed their settings.
          await writeHostConfig(ctx.globalArgs.dataDir, {
            ...(await readHostConfig(ctx.globalArgs.dataDir)),
            cloudHypervisorVersion: ch.target,
            firmwareTag: LATEST_FW_TAG,
          });
          ctx.logger.info(
            "Selected cloud-hypervisor {from} -> {to}, firmware {ffrom} -> {fto}",
            {
              from: cfg.cloudHypervisorVersion,
              to: ch.target,
              ffrom: cfg.firmwareTag,
              fto: LATEST_FW_TAG,
            },
          );
        } else {
          ctx.logger.info(
            "Already on the latest: cloud-hypervisor {ch}, firmware {fw}",
            { ch: ch.target, fw: LATEST_FW_TAG },
          );
        }
        return await run(ctx, null);
      },
    },
    install: {
      description:
        "Prepare the host (idempotent): data dirs, missing OS packages, pinned cloud-hypervisor and firmware for its architecture. Then report host facts.",
      arguments: InstallArgs,
      execute: async (args: InstallArgs, ctx: Ctx) => await run(ctx, args),
    },
    installConsoleAgent: {
      description:
        "Optional, for use with nox: install (or update and re-enroll) nox-console-agent, which relays SSH to this host's VMs for a nox UI's web console. Downloads the agent from that UI. vm doesn't need it.",
      arguments: ConsoleAgentArgs,
      execute: async (args: ConsoleAgentArgs, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const worker = ctx.globalArgs.worker ?? Deno.hostname();
        const changed = await installAgent(runner, { ...args, worker });
        ctx.logger.info("Console agent: {changed}", {
          changed: changed.join("; "),
        });
        // The unit restarts at once; give it a moment so a crash loop shows here.
        await new Promise((r) => setTimeout(r, 2000));
        if (!(await agentActive(runner))) {
          throw new Error(
            "nox-console-agent did not stay up; see journalctl -u nox-console-agent",
          );
        }
        return await run(ctx, null);
      },
    },
    bootstrapUpdate: {
      description:
        "On a host nox manages: refresh the components nox-bootstrap keeps (console agent, nox-migrate, nox-agent, nox-host, nox-bootstrap) from the nox UI it joined through (nox-bootstrap update). Elsewhere use install or upgrade.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        if (!(await pathExists(BOOTSTRAP_BIN))) {
          throw new Error(
            `${BOOTSTRAP_BIN} isn't on this host (it joined before nox-bootstrap); fetch nox-bootstrap from its nox UI (/api/v1/agent/download/bootstrap/<arch>) and run nox-bootstrap adopt on it once`,
          );
        }
        const ver = async () =>
          (await runner.run(BOOTSTRAP_BIN, ["version"], { allowFailure: true }))
            .stdout.trim();
        const update = async () => {
          const r = await runner.run(BOOTSTRAP_BIN, ["update"], {
            allowFailure: true,
          });
          if (r.code !== 0) {
            throw new Error(
              `nox-bootstrap update: ${
                (r.stderr || r.stdout).trim().slice(-1500)
              }`,
            );
          }
          ctx.logger.info("{out}", {
            out: r.stdout.trim().split("\n").slice(-3).join("; "),
          });
        };
        const before = await ver();
        await update();
        // An update that replaced nox-bootstrap itself ran the old one's component list; the new
        // one may know more (nox-host), so it runs once more.
        const after = await ver();
        if (after !== before) {
          ctx.logger.info(
            "nox-bootstrap {from} → {to}; updating again with the new one",
            { from: before, to: after },
          );
          await update();
        }
        return await run(ctx, null);
      },
    },
    bootstrapLeave: {
      description:
        "On a host nox manages: take this machine out of nox. In a few seconds (so this step can report), nox-bootstrap leave stops and removes the worker and the console agent. VM disks and /opt/vm stay. Refused while VMs run here.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const running = (await runner.run("systemctl", [
          "list-units",
          "--state=active",
          "--no-legend",
          "--plain",
          "nox-vm@*",
          "vm@*",
        ], { allowFailure: true })).stdout.trim();
        if (running) {
          throw new Error(
            `VMs still run here: ${
              running.split("\n").map((l) => l.split(" ")[0]).join(", ")
            }`,
          );
        }
        if (!(await pathExists(BOOTSTRAP_BIN))) {
          throw new Error(
            `${BOOTSTRAP_BIN} isn't on this host; clean it up by hand`,
          );
        }
        // Deferred: leaving stops this worker, which would cut this step off mid-run.
        await runner.run("systemd-run", [
          "--unit",
          "nox-bootstrap-leave",
          "--collect",
          "--on-active=10s",
          BOOTSTRAP_BIN,
          "leave",
        ]);
        ctx.logger.info(
          "nox-bootstrap leave runs in 10 s; the worker stops then",
        );
        return { dataHandles: [] };
      },
    },
    prune: {
      description:
        "Remove cloud-hypervisor versions and firmware builds that neither the host's selection nor any VM config on it uses (after an upgrade and its re-apply). A VM still running an old binary keeps running.",
      arguments: z.object({
        dryRun: z.boolean().default(false).describe(
          "Only report what would be removed",
        ),
      }),
      execute: async (args: { dryRun: boolean }, ctx: Ctx) => {
        await requireHypervisorHost();
        const gone = await pruneComponents(ctx, args.dryRun);
        ctx.logger.info(
          args.dryRun ? "Would remove: {gone}" : "Removed: {gone}",
          { gone: gone.join(", ") || "nothing (all in use)" },
        );
        return await run(ctx, null);
      },
    },
    sync: {
      description:
        "Refresh host facts and health: capacity, storage, tools, capabilities, each placed VM's recorded vs observed state, orphaned VM units/dirs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) =>
        await run(ctx, null),
    },
  },
};
