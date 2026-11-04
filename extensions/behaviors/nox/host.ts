/**
 * `@ehazlett/nox/host` — one instance per hypervisor host. `install` prepares
 * the host (data dirs, OS packages, pinned cloud-hypervisor + firmware for the
 * host's architecture); both methods report capacity, storage, tooling,
 * capabilities, and what VM data says is placed on the host.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { commandExists, denoRunner, pathExists, type Runner } from "./_lib/exec.ts";
import { AbsPath, DEFAULT_DATA_DIR, kvmPresent, layout, requireHypervisorHost } from "./_lib/paths.ts";
import { chPaths, CLOUD_HYPERVISOR, DEFAULT_CH_VERSION, FIRMWARE, firmwarePath, hostArch } from "./_lib/artifacts.ts";
import { ensureArtifact, ensurePackages } from "./_lib/install.ts";
import { type Supervisor, supervisorFor, type SupervisorHandle } from "./_lib/supervisor/mod.ts";
import { unitName } from "./_lib/supervisor/systemd.ts";
import { agentActive, installAgent } from "./_lib/consoleagent.ts";

const GlobalArgsSchema = z.object({
  worker: z.string().optional().describe("swamp worker name for this host (set by create-vm); defaults to the hostname"),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR).describe("Root for images, volumes, VM runtime dirs and network scripts"),
  cloudHypervisorVersion: z.string().default(DEFAULT_CH_VERSION).describe(
    `cloud-hypervisor release to install/probe (known: ${Object.keys(CLOUD_HYPERVISOR).join(", ")})`,
  ),
  cloudHypervisorBinary: AbsPath.optional().describe("Override the probed binary (default: nox-installed for the version)"),
  cloudHypervisorFirmware: AbsPath.optional().describe("Override the probed firmware (default: nox-installed for the arch)"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Tools the nox types shell out to. */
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
const VM_TYPES = ["@ehazlett/nox/cloud-hypervisor"];

const HostSchema = z.object({
  hostname: z.string(),
  kernel: z.string(),
  arch: z.string(),
  cpus: z.number(),
  memoryBytes: z.number(),
  memoryAvailableBytes: z.number(),
  dataDir: z.string(),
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
    cloudHypervisor: z.object({
      version: z.string().nullable(),
      binary: z.string(),
      firmwarePath: z.string(),
      firmware: z.boolean(),
      usable: z.boolean(),
    }),
  }),
  ready: z.boolean(),
  worker: z.string(),
  vms: z.array(z.object({
    name: z.string(),
    type: z.string(),
    state: z.string().describe("State in the VM's latest data"),
    observedState: z.string().describe("Process state seen on the host now"),
    drift: z.boolean().describe("Data and host disagree; run the VM's sync (check-hosts does)"),
    vcpus: z.number(),
    memoryMb: z.number(),
    keys: z.object({ status: z.string(), lastError: z.string().nullable() }).nullable()
      .describe("SSH key sync state from the VM's keys data (null when it has none)"),
  })),
  orphans: z.array(z.object({ name: z.string(), kind: z.enum(["unit", "dir"]) })).describe(
    "VM units or runtime dirs on the host with no VM data",
  ),
  health: z.object({ ok: z.boolean(), issues: z.array(z.string()) }),
  committed: z.object({ vcpus: z.number(), memoryMb: z.number() }),
  syncedAt: z.string(),
});
type HostData = z.infer<typeof HostSchema>;

type DataRecord = { name: string; modelName?: string; modelType?: string; attributes: Record<string, unknown> };
type Ctx = {
  globalArgs: GlobalArgs;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
  _supervisor?: Supervisor;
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
};

async function detectReflink(runner: Runner, dir: string): Promise<boolean> {
  const a = `${dir}/.reflink-probe-${crypto.randomUUID().slice(0, 8)}`;
  const b = `${a}.copy`;
  try {
    await Deno.writeTextFile(a, "probe");
    const r = await runner.run("cp", ["--reflink=always", a, b], { allowFailure: true });
    return r.code === 0;
  } finally {
    await Deno.remove(a).catch(() => {});
    await Deno.remove(b).catch(() => {});
  }
}

/** VMs whose latest data places them on `hostname`. */
async function placedVms(ctx: Ctx, hostname: string): Promise<PlacedVm[]> {
  const pred = `(${VM_TYPES.map((t) => `modelType == "${t}"`).join(" || ")}) && name == "vm" && attributes.host == "${hostname}"`;
  const recs = (await ctx.queryData(pred)) as DataRecord[];
  const keyPred = `(${VM_TYPES.map((t) => `modelType == "${t}"`).join(" || ")}) && name == "keys"`;
  const keyRecs = (await ctx.queryData(keyPred).catch(() => [])) as DataRecord[];
  const keysOf = new Map(keyRecs.map((r) => [r.modelName, r.attributes as { status?: string; lastError?: string | null }]));
  return recs.map((r) => {
    const a = r.attributes as {
      name?: string;
      state?: string;
      vcpus?: number;
      memoryMb?: number;
      supervisor?: SupervisorHandle;
    };
    const name = a.name ?? r.name;
    return {
      name,
      type: r.modelType ?? "",
      state: a.state ?? "unknown",
      vcpus: a.vcpus ?? 0,
      memoryMb: a.memoryMb ?? 0,
      handle: a.supervisor ?? { kind: "systemd", ref: unitName(name) },
      keys: (() => {
        const k = keysOf.get(r.modelName ?? name) ?? keysOf.get(name);
        return k?.status ? { status: k.status, lastError: k.lastError ?? null } : null;
      })(),
    };
  }).sort((x, y) => x.name.localeCompare(y.name));
}

const ACTIVE = new Set(["running", "starting", "paused", "stopping"]);

/** Does a recorded VM state disagree with the process state seen on the host? Exported for tests. */
export function isDrift(recorded: string, observed: string): boolean {
  const up = observed === "running" || observed === "starting" || observed === "stopping";
  if (ACTIVE.has(recorded)) return !up;
  if (recorded === "absent") return observed !== "absent";
  return up || (observed === "absent" && recorded !== "unknown");
}

/** Compare recorded VMs with what the supervisor and data dir show. */
async function checkVms(
  sup: Supervisor,
  vmsDir: string,
  placed: PlacedVm[],
): Promise<{ vms: HostData["vms"]; orphans: HostData["orphans"] }> {
  const vms: HostData["vms"] = [];
  for (const v of placed) {
    const observedState = (await sup.status(v.handle).catch(() => ({ state: "unknown" }))).state;
    vms.push({
      name: v.name,
      type: v.type,
      state: v.state,
      observedState,
      drift: isDrift(v.state, observedState),
      vcpus: v.vcpus,
      memoryMb: v.memoryMb,
      keys: v.keys,
    });
  }
  const known = new Set(placed.map((v) => v.name));
  const orphans: HostData["orphans"] = [];
  for (const name of await sup.list()) if (!known.has(name)) orphans.push({ name, kind: "unit" });
  try {
    for await (const e of Deno.readDir(vmsDir)) {
      if (e.isDirectory && !known.has(e.name)) orphans.push({ name: e.name, kind: "dir" });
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
  if (h.missingTools.length) issues.push(`missing tools: ${h.missingTools.join(", ")}`);
  if (!h.capabilities.cloudHypervisor.usable) issues.push("cloud-hypervisor not usable; run host.install");
  if (h.storage.totalBytes > 0 && h.storage.freeBytes / h.storage.totalBytes < 0.1) {
    issues.push(`low storage: ${Math.round(h.storage.freeBytes / 2 ** 30)} GiB free on ${h.dataDir}`);
  }
  for (const v of h.vms) if (v.drift) issues.push(`VM ${v.name}: data says ${v.state}, host shows ${v.observedState}`);
  for (const v of h.vms) {
    if (v.keys?.status === "error") issues.push(`VM ${v.name}: SSH keys not applied: ${v.keys.lastError ?? "unknown error"}`);
  }
  for (const o of h.orphans) issues.push(`orphaned VM ${o.kind} ${o.name} (no VM data)`);
  return issues;
}

/** Gather host facts. Exported for tests. */
export async function collectHost(
  runner: Runner,
  g: GlobalArgs,
  vms: HostData["vms"],
  orphans: HostData["orphans"] = [],
): Promise<HostData> {
  const L = layout(g.dataDir);
  const mem = Deno.systemMemoryInfo();
  const tools: Record<string, boolean> = {};
  for (const t of REQUIRED_TOOLS) tools[t] = await commandExists(runner, t);
  const missingTools = Object.entries(tools).filter(([, ok]) => !ok).map(([t]) => t);

  const binary = g.cloudHypervisorBinary ?? chPaths(g.cloudHypervisorVersion).vmm;
  const fwPath = g.cloudHypervisorFirmware ?? firmwarePath(hostArch());
  let chVersion: string | null = null;
  if (await commandExists(runner, binary)) {
    const r = await runner.run(binary, ["--version"], { allowFailure: true });
    chVersion = r.code === 0 ? (r.stdout.trim().split(/\s+/).pop() ?? null) : null;
  }
  const kvm = await kvmPresent(runner);
  const firmware = await pathExists(fwPath);

  const rootExists = await pathExists(L.root);
  const storageDir = rootExists ? L.root : "/";
  const fsType = (await runner.run("stat", ["-f", "-c", "%T", storageDir])).stdout.trim();
  const df = (await runner.run("df", ["-B1", "--output=size,avail", storageDir])).stdout.trim().split("\n").pop()!
    .trim().split(/\s+/).map(Number);
  const reflink = rootExists ? await detectReflink(runner, L.root) : false;

  const active = vms.filter((v) => ACTIVE.has(v.state));
  const host: Omit<HostData, "health"> = {
    hostname: Deno.hostname(),
    kernel: Deno.osRelease(),
    arch: Deno.build.arch,
    cpus: navigator.hardwareConcurrency,
    memoryBytes: mem.total,
    memoryAvailableBytes: mem.available,
    dataDir: L.root,
    storage: { fsType, totalBytes: df[0] ?? 0, freeBytes: df[1] ?? 0, reflink },
    tools,
    missingTools,
    capabilities: {
      kvm,
      cloudHypervisor: {
        version: chVersion,
        binary,
        firmwarePath: fwPath,
        firmware,
        usable: kvm && firmware && chVersion !== null,
      },
    },
    ready: kvm && missingTools.length === 0 && rootExists,
    worker: g.worker ?? Deno.hostname(),
    vms,
    orphans,
    committed: {
      vcpus: active.reduce((n, v) => n + v.vcpus, 0),
      memoryMb: active.reduce((n, v) => n + v.memoryMb, 0),
    },
    syncedAt: new Date().toISOString(),
  };
  const issues = healthIssues(host);
  return { ...host, health: { ok: issues.length === 0, issues } };
}

const InstallArgs = z.object({
  packages: z.boolean().default(true).describe("Install missing OS packages (Debian/Ubuntu)"),
  cloudHypervisor: z.boolean().default(true).describe("Install the pinned cloud-hypervisor + firmware for this arch"),
});
type InstallArgs = z.infer<typeof InstallArgs>;

const ConsoleAgentArgs = z.object({
  url: z.string().url().describe("nox UI URL the agent dials (it also serves the agent binary)"),
  enrollToken: z.string().min(16).meta({ sensitive: true }).describe("One-time enrollment token from the nox UI"),
  caCert: z.string().default("").describe("PEM of the CA for the UI's certificate (empty when publicly trusted)"),
  allow: z.array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/)).min(1)
    .describe("VM subnets the agent may relay SSH to"),
});
type ConsoleAgentArgs = z.infer<typeof ConsoleAgentArgs>;

/** Provision the host. Returns a human-readable list of what changed. */
async function provision(ctx: Ctx, runner: Runner, args: InstallArgs): Promise<string[]> {
  const g = ctx.globalArgs;
  const changed: string[] = [];
  const L = layout(g.dataDir);
  for (const d of [L.root, L.images, L.volumes, L.networks]) await Deno.mkdir(d, { recursive: true, mode: 0o755 });
  await Deno.mkdir(L.vms, { recursive: true, mode: 0o700 });
  if (args.packages) {
    const pkgs = await ensurePackages(runner, REQUIRED_TOOLS);
    if (pkgs.length) changed.push(`packages: ${pkgs.join(" ")}`);
  }
  if (args.cloudHypervisor) {
    const release = CLOUD_HYPERVISOR[g.cloudHypervisorVersion];
    if (!release) {
      throw new Error(
        `unknown cloud-hypervisor version ${g.cloudHypervisorVersion}; known: ${Object.keys(CLOUD_HYPERVISOR).join(", ")}`,
      );
    }
    const arch = hostArch();
    const p = chPaths(g.cloudHypervisorVersion);
    if (await ensureArtifact(runner, release[arch].vmm, p.vmm, 0o755)) changed.push(p.vmm);
    if (await ensureArtifact(runner, release[arch].remote, p.remote, 0o755)) changed.push(p.remote);
    const fw = firmwarePath(arch);
    if (await ensureArtifact(runner, FIRMWARE[arch], fw, 0o644)) changed.push(fw);
  }
  return changed;
}

async function run(ctx: Ctx, install: InstallArgs | null) {
  await requireHypervisorHost();
  const runner = ctx._runner ?? denoRunner;
  if (install) {
    const changed = await provision(ctx, runner, install);
    ctx.logger.info("Installed: {changed}", { changed: changed.join("; ") || "nothing (already up to date)" });
  }
  const sup = ctx._supervisor ?? supervisorFor("systemd", runner);
  const { vms, orphans } = await checkVms(sup, layout(ctx.globalArgs.dataDir).vms, await placedVms(ctx, Deno.hostname()));
  const data = await collectHost(runner, ctx.globalArgs, vms, orphans);
  for (const issue of data.health.issues) ctx.logger.info("Issue: {issue}", { issue });
  ctx.logger.info("Host {hostname}: ready={ready} missing={missing} cloud-hypervisor={ch}", {
    hostname: data.hostname,
    ready: data.ready,
    missing: data.missingTools.join(",") || "none",
    ch: data.capabilities.cloudHypervisor.version ?? "absent",
  });
  return { dataHandles: [await ctx.writeResource("host", "host", data)] };
}

/** Host behavior definition. */
export const behavior = {
  type: "@ehazlett/nox/host",
  version: "2026.11.04.2",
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
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    host: {
      description: "Host capacity, storage, tooling, capabilities and placed VMs",
      schema: HostSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    install: {
      description:
        "Prepare the host (idempotent): data dirs, missing OS packages, pinned cloud-hypervisor and firmware for its architecture. Then report host facts.",
      arguments: InstallArgs,
      execute: async (args: InstallArgs, ctx: Ctx) => await run(ctx, args),
    },
    installConsoleAgent: {
      description:
        "Install (or update and re-enroll) nox-console-agent, which relays SSH to this host's VMs for the nox UI's web console. Downloads the agent from the UI.",
      arguments: ConsoleAgentArgs,
      execute: async (args: ConsoleAgentArgs, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const worker = ctx.globalArgs.worker ?? Deno.hostname();
        const changed = await installAgent(runner, { ...args, worker });
        ctx.logger.info("Console agent: {changed}", { changed: changed.join("; ") });
        // The unit restarts at once; give it a moment so a crash loop shows here.
        await new Promise((r) => setTimeout(r, 2000));
        if (!(await agentActive(runner))) throw new Error("nox-console-agent did not stay up; see journalctl -u nox-console-agent");
        return await run(ctx, null);
      },
    },
    sync: {
      description:
        "Refresh host facts and health: capacity, storage, tools, capabilities, each placed VM's recorded vs observed state, orphaned VM units/dirs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => await run(ctx, null),
    },
  },
};
