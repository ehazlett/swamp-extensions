/**
 * `@ehazlett/nox/host` — one instance per hypervisor host. Hypervisor-agnostic:
 * prepares the data directories and reports capacity, storage, tooling,
 * virtualization capabilities, and what VM data says is placed on the host.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { commandExists, denoRunner, pathExists, type Runner } from "./_lib/exec.ts";
import { AbsPath, DEFAULT_DATA_DIR, DEFAULT_FIRMWARE, kvmPresent, layout, requireHypervisorHost } from "./_lib/paths.ts";

const GlobalArgsSchema = z.object({
  dataDir: AbsPath.default(DEFAULT_DATA_DIR).describe("Root for images, volumes, VM runtime dirs and network scripts"),
  cloudHypervisorBinary: z.string().default("cloud-hypervisor").describe("Probed for the cloud-hypervisor capability"),
  cloudHypervisorFirmware: AbsPath.default(DEFAULT_FIRMWARE).describe("Probed for the cloud-hypervisor capability"),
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

  let chVersion: string | null = null;
  if (await commandExists(runner, g.cloudHypervisorBinary)) {
    const r = await runner.run(g.cloudHypervisorBinary, ["--version"], { allowFailure: true });
    chVersion = r.code === 0 ? (r.stdout.trim().split(/\s+/).pop() ?? null) : null;
  }
  const kvm = await kvmPresent(runner);
  const firmware = await pathExists(g.cloudHypervisorFirmware);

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
      cloudHypervisor: { version: chVersion, firmware, usable: kvm && firmware && chVersion !== null },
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

async function run(ctx: Ctx, prepare: boolean) {
  await requireHypervisorHost();
  const runner = ctx._runner ?? denoRunner;
  if (prepare) {
    const L = layout(ctx.globalArgs.dataDir);
    for (const d of [L.root, L.images, L.volumes, L.networks]) await Deno.mkdir(d, { recursive: true, mode: 0o755 });
    await Deno.mkdir(L.vms, { recursive: true, mode: 0o700 });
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
      description: "Create the data directories (idempotent) and report host facts. Does not install packages.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => await run(ctx, true),
    },
    sync: {
      description: "Refresh host facts: capacity, storage, tools, capabilities, placed VMs",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => await run(ctx, false),
    },
  },
};
