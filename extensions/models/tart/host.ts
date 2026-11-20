/**
 * `@ehazlett/tart/host` — the Mac a swamp worker runs Tart VMs on: whether
 * Tart is installed and can reach its data directory, how much room is left,
 * and what its VMs take. `install` installs or upgrades Tart with Homebrew.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { unset } from "./_lib/args.ts";
import { liveHost, type TartHost } from "./_lib/host.ts";
import {
  type Domain,
  jobLabel,
  Launchd,
  renderPlist,
  resolveDomain,
} from "./_lib/launchd.ts";
import { macFacts, volumeOf } from "./_lib/mac.ts";
import { readImages } from "./_lib/oci.ts";
import { logPath, stateDir } from "./_lib/paths.ts";
import { Tart } from "./_lib/tart.ts";

/** Schema identifier of a host record. */
export const HOST_SCHEMA = "ehazlett.tart.host/v1" as const;

/** The Homebrew formula Tart comes from. */
export const FORMULA = "openai/tools/tart";

const AbsPath = z.string().regex(/^\/[^\0]*$/, "an absolute path");

/** The Mac's Tart installation. */
export const GlobalArgsSchema = z.object({
  worker: unset(z.string()).describe(
    "swamp worker name of the Mac; recorded for workflows to target",
  ),
  tartPath: AbsPath.default("/opt/homebrew/bin/tart").describe(
    "The tart binary",
  ),
  tartHome: unset(AbsPath).describe(
    "Tart's data directory (TART_HOME), e.g. on an external volume",
  ),
  brewPath: AbsPath.default("/opt/homebrew/bin/brew").describe(
    "The brew binary install uses",
  ),
  launchdDomain: z.string().regex(/^(auto|(gui|user)\/\d+)$/).default("auto")
    .describe("The launchd domain VMs run in; auto picks as vm does"),
  commandTimeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
});

/** The Mac's Tart installation, parsed. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Whether launchd jobs can use the data directory. */
const Access = z.enum(["ok", "denied", "notNeeded", "notChecked"]);

/** What the Mac looks like to Tart. */
export const HostSchema = z.object({
  schema: z.literal(HOST_SCHEMA),
  hostname: z.string(),
  worker: z.string().nullable(),
  macosVersion: z.string().nullable(),
  cpuBrand: z.string().nullable(),
  cpus: z.number().int().nullable(),
  memoryBytes: z.number().int().nullable(),
  tart: z.object({
    path: z.string(),
    installed: z.boolean(),
    version: z.string().nullable(),
  }),
  tartHome: z.object({
    path: z.string().describe("TART_HOME, or Tart's default ~/.tart"),
    exists: z.boolean(),
    mountPoint: z.string().nullable(),
    fsType: z.string().nullable(),
    apfs: z.boolean().describe("Clones are copy-on-write only on APFS"),
    totalBytes: z.number().nullable(),
    freeBytes: z.number().nullable(),
    volumeAccess: Access.describe(
      "Whether launchd jobs may use it: an external volume needs Full Disk Access for tart.app",
    ),
  }),
  launchd: z.object({
    domain: z.string().nullable(),
    gui: z.boolean().describe("Whether the worker user has a GUI session"),
  }),
  vms: z.object({
    total: z.number().int(),
    running: z.number().int(),
    cpusRunning: z.number().int().describe("vCPUs of running VMs"),
    memoryMbRunning: z.number().int().describe("Memory of running VMs"),
    names: z.array(z.string()),
  }),
  images: z.number().int().describe("Cached OCI images"),
  problems: z.array(z.string()).describe(
    "What would stop VMs from running here, in words",
  ),
  action: z.enum(["sync", "install"]),
  changed: z.boolean(),
  at: z.string().datetime(),
});

/** One host record. */
export type HostRecord = z.infer<typeof HostSchema>;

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

type Seam = { _host?: TartHost };

/**
 * The launchd job that checks volume access, run once and removed. A VM name
 * cannot start with `_`, so its label, plist, and log never collide with a VM's.
 */
export const PROBE = "_probe";

/**
 * Whether a launchd job can list Tart's VMs in `home`. macOS privacy
 * protection refuses launchd jobs on external volumes until tart.app has Full
 * Disk Access, and Tart then fails or hangs. The check runs the same tart as
 * VMs do, under launchd, and gives it 20 seconds.
 */
async function probeAccess(
  host: TartHost,
  g: GlobalArgs,
  launchd: Launchd,
  home: string,
): Promise<"ok" | "denied"> {
  const label = jobLabel(PROBE);
  const dir = `${stateDir(host.home)}/launchd`;
  const plist = `${dir}/${label}.plist`;
  const log = logPath(host.home, PROBE);
  await host.mkdir(dir);
  await host.mkdir(log.slice(0, log.lastIndexOf("/")));
  await host.remove(log);
  await host.writeFile(
    plist,
    renderPlist({
      label,
      program: g.tartPath,
      args: ["list", "--format", "json"],
      env: { TART_HOME: home },
      log,
      runAtLoad: true,
    }),
  );
  await launchd.bootout(label);
  await launchd.bootstrap(plist);
  try {
    const deadline = host.now().getTime() + 20_000;
    for (;;) {
      const j = await launchd.print(label);
      if (j.pid === null && j.lastExit !== null && !/never/.test(j.lastExit)) {
        return j.lastExit === "0" ? "ok" : "denied";
      }
      if (host.now().getTime() >= deadline) return "denied";
      await host.sleep(500);
    }
  } finally {
    await launchd.bootout(label);
    await host.remove(plist);
  }
}

/** Read everything about the Mac; never fails for a problem it can name. */
async function inspect(
  ctx: Context,
  host: TartHost,
  action: "sync" | "install",
  changed: boolean,
  checkAccess: boolean,
) {
  const g = ctx.globalArgs;
  if (host.os !== "darwin" || host.arch !== "aarch64") {
    throw new Error(
      `Tart runs on Apple silicon Macs; this worker is ${host.os}/${host.arch}`,
    );
  }
  const t = g.commandTimeoutMs;
  const problems: string[] = [];
  const home = g.tartHome ?? `${host.home}/.tart`;
  const installed = (await host.kind(g.tartPath)) === "file";
  const homeExists = (await host.kind(home)) === "dir";
  const tart = new Tart(host.run, {
    path: g.tartPath,
    home: g.tartHome ?? null,
    timeoutMs: t,
  });

  let version: string | null = null;
  let list: Awaited<ReturnType<Tart["list"]>> = [];
  const vms = { total: 0, running: 0, cpusRunning: 0, memoryMbRunning: 0 };
  const names: string[] = [];
  if (!installed) {
    problems.push(
      `tart is not installed at ${g.tartPath}; run install, or brew install ${FORMULA}`,
    );
  } else if (g.tartHome !== undefined && !homeExists) {
    // Tart would create an empty directory in place of an unmounted volume.
    problems.push(
      `TART_HOME ${g.tartHome} does not exist; is its volume mounted?`,
    );
    version = await tart.version();
  } else {
    version = await tart.version();
    list = await tart.list();
    for (const e of list.filter((e) => e.source === "local")) {
      names.push(e.name);
      vms.total++;
      if (e.state === "running") {
        vms.running++;
        const vm = await tart.get(e.name);
        vms.cpusRunning += vm.cpu;
        vms.memoryMbRunning += vm.memoryMb;
      }
    }
  }

  const vol = homeExists ? await volumeOf(host, home, t) : null;
  const apfs = vol?.fsType === "apfs";
  if (vol && !apfs) {
    problems.push(
      `${home} is on ${
        vol.fsType ?? "an unknown file system"
      }, not APFS: every clone copies the whole disk`,
    );
  }

  const uid = await host.uid();
  let domain: Domain | null = null;
  let gui = false;
  try {
    domain = await resolveDomain(host.run, uid, g.launchdDomain, t);
    gui = domain.startsWith("gui/");
  } catch (e) {
    problems.push((e as Error).message);
  }

  let access: z.infer<typeof Access> = "notChecked";
  if (!home.startsWith("/Volumes/")) {
    access = "notNeeded";
  } else if (checkAccess && installed && homeExists && domain !== null) {
    access = await probeAccess(host, g, new Launchd(host.run, domain, t), home);
    if (access === "denied") {
      problems.push(
        `launchd jobs cannot use ${home}: in System Settings → Privacy & Security → Full Disk Access, add tart.app (/opt/homebrew/opt/tart/libexec/tart.app)`,
      );
    }
  }

  const facts = await macFacts(host, t);
  const data = HostSchema.parse({
    schema: HOST_SCHEMA,
    hostname: host.hostname(),
    worker: g.worker ?? null,
    ...facts,
    tart: { path: g.tartPath, installed, version },
    tartHome: {
      path: home,
      exists: homeExists,
      mountPoint: vol?.mountPoint ?? null,
      fsType: vol?.fsType ?? null,
      apfs,
      totalBytes: vol?.totalBytes ?? null,
      freeBytes: vol?.freeBytes ?? null,
      volumeAccess: access,
    },
    launchd: { domain, gui },
    vms: { ...vms, names },
    images: (await readImages(host, tart, home, list)).length,
    problems,
    action,
    changed,
    at: host.now().toISOString(),
  });
  for (const p of problems) ctx.logger.warning("{problem}", { problem: p });
  return { dataHandles: [await ctx.writeResource("host", "host", data)] };
}

/** Run brew without a shell, with Homebrew's own directories on PATH. */
async function brew(
  host: TartHost,
  g: GlobalArgs,
  args: string[],
  timeoutMs: number,
) {
  const r = await host.run(g.brewPath, args, timeoutMs, {
    env: {
      PATH: `${
        g.brewPath.slice(0, g.brewPath.lastIndexOf("/"))
      }:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOMEBREW_NO_ENV_HINTS: "1",
      // Reads are quick and take the taps as they are; upgrade updates them.
      ...(args[0] === "upgrade" ? {} : { HOMEBREW_NO_AUTO_UPDATE: "1" }),
    },
  });
  if (r.code !== 0) {
    throw new Error(
      `brew ${args.join(" ")} exited ${r.code}: ${
        (r.stderr.trim() || r.stdout.trim()).slice(-2000)
      }`,
    );
  }
  return r.stdout;
}

async function tartVersion(host: TartHost, g: GlobalArgs): Promise<string> {
  const r = await host.run(g.tartPath, ["--version"], g.commandTimeoutMs);
  return r.stdout.trim();
}

const InstallArgs = z.object({
  upgrade: z.boolean().default(false).describe(
    "Upgrade Tart when it is already installed",
  ),
  timeoutSeconds: z.number().int().min(60).max(7200).default(1800),
});
type InstallArgsT = z.infer<typeof InstallArgs> & Seam;

async function install(ctx: Context, host: TartHost, a: InstallArgsT) {
  const g = ctx.globalArgs;
  if (host.os !== "darwin" || host.arch !== "aarch64") {
    throw new Error(
      `Tart runs on Apple silicon Macs; this worker is ${host.os}/${host.arch}`,
    );
  }
  if ((await host.kind(g.brewPath)) !== "file") {
    throw new Error(
      `Homebrew is not installed at ${g.brewPath}; install it (https://brew.sh) or set brewPath`,
    );
  }
  const ms = a.timeoutSeconds * 1000;
  const formulae =
    (await brew(host, g, ["list", "--formula", "--full-name"], ms))
      .split("\n").map((l) => l.trim());
  const other = formulae.find((f) => /(^|\/)tart$/.test(f) && f !== FORMULA);
  if (other) {
    throw new Error(
      `Tart is installed from ${other}; uninstall it (brew uninstall ${other}) to install ${FORMULA}`,
    );
  }
  let changed = false;
  if (!formulae.includes(FORMULA)) {
    // Homebrew refuses formulae from taps it has not been told to trust.
    await brew(host, g, ["trust", "--formula", FORMULA], ms);
    ctx.logger.info("Installing {formula}", { formula: FORMULA });
    await brew(host, g, ["install", FORMULA], ms);
    changed = true;
  } else if (a.upgrade) {
    // brew upgrade does nothing to a current formula; the version says.
    const before = await tartVersion(host, g);
    await brew(host, g, ["upgrade", FORMULA], ms);
    const after = await tartVersion(host, g);
    changed = after !== before;
    if (changed) {
      ctx.logger.info("Upgraded Tart from {before} to {after}", {
        before,
        after,
      });
    }
  }
  if (!changed) {
    ctx.logger.info("{formula} is already installed; nothing to do", {
      formula: FORMULA,
    });
  }
  return await inspect(ctx, host, "install", changed, false);
}

/** The `@ehazlett/tart/host` behavior. */
export const model = {
  type: "@ehazlett/tart/host",
  version: "2026.11.20.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    host: {
      description:
        "The Mac's Tart installation, data directory, and VMs (ehazlett.tart.host/v1)",
      schema: HostSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    sync: {
      description:
        "Record Tart's version, the data directory's volume and free space, whether launchd jobs can use it, and what VMs take",
      arguments: z.object({
        checkVolumeAccess: z.boolean().default(true).describe(
          "On an external volume, run tart once under launchd to see whether macOS lets it in",
        ),
      }),
      execute: (a: { checkVolumeAccess: boolean } & Seam, ctx: Context) =>
        inspect(ctx, a._host ?? liveHost(), "sync", false, a.checkVolumeAccess),
    },
    install: {
      description: `Install Tart with Homebrew (${FORMULA}), or upgrade it`,
      arguments: InstallArgs,
      execute: (a: InstallArgsT, ctx: Context) =>
        install(ctx, a._host ?? liveHost(), a),
    },
  },
};
