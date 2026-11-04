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

const GlobalArgsSchema = z.object({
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
  vms: z.array(z.object({
    name: z.string(),
    type: z.string(),
    state: z.string(),
    vcpus: z.number(),
    memoryMb: z.number(),
  })),
  committed: z.object({ vcpus: z.number(), memoryMb: z.number() }),
  syncedAt: z.string(),
});
type HostData = z.infer<typeof HostSchema>;

type DataRecord = { name: string; modelType?: string; attributes: Record<string, unknown> };
type Ctx = {
  globalArgs: GlobalArgs;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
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
async function placedVms(ctx: Ctx, hostname: string): Promise<HostData["vms"]> {
  const pred = `(${VM_TYPES.map((t) => `modelType == "${t}"`).join(" || ")}) && name == "vm" && attributes.host == "${hostname}"`;
  const recs = (await ctx.queryData(pred)) as DataRecord[];
  return recs.map((r) => {
    const a = r.attributes as { name?: string; state?: string; vcpus?: number; memoryMb?: number };
    return {
      name: a.name ?? r.name,
      type: r.modelType ?? "",
      state: a.state ?? "unknown",
      vcpus: a.vcpus ?? 0,
      memoryMb: a.memoryMb ?? 0,
    };
  }).sort((x, y) => x.name.localeCompare(y.name));
}

const ACTIVE = new Set(["running", "starting", "paused", "stopping"]);

/** Gather host facts. Exported for tests. */
export async function collectHost(runner: Runner, g: GlobalArgs, vms: HostData["vms"]): Promise<HostData> {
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
  return {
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
    vms,
    committed: {
      vcpus: active.reduce((n, v) => n + v.vcpus, 0),
      memoryMb: active.reduce((n, v) => n + v.memoryMb, 0),
    },
    syncedAt: new Date().toISOString(),
  };
}

const InstallArgs = z.object({
  packages: z.boolean().default(true).describe("Install missing OS packages (Debian/Ubuntu)"),
  cloudHypervisor: z.boolean().default(true).describe("Install the pinned cloud-hypervisor + firmware for this arch"),
});
type InstallArgs = z.infer<typeof InstallArgs>;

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
  const data = await collectHost(runner, ctx.globalArgs, await placedVms(ctx, Deno.hostname()));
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
  version: "2026.11.03.1",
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
    sync: {
      description: "Refresh host facts: capacity, storage, tools, capabilities, placed VMs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => await run(ctx, null),
    },
  },
};
