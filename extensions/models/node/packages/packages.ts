/**
 * `@ehazlett/node/packages` — survey and apply package updates through apt,
 * dnf, or Homebrew, with one set of methods and one record shape for all
 * three.
 *
 * `upgrade` changes the host only with `confirm: true`; without it, it records
 * what it would install and installs nothing. A survey whose index could not
 * be refreshed says so (`refreshed: false`) rather than passing a stale "no
 * updates" off as a patched host.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  commandLocale,
  type CommandResult,
  CommandTimeout,
  instanceName,
  runCommand,
} from "../../_lib/command.ts";
import { nodeName } from "../../_lib/node.ts";
import { identity, PrivilegeError, type Runner } from "../../_lib/privilege.ts";
import {
  detectManager,
  type Manager,
  packageKey,
  type Update,
} from "./managers.ts";

/** Schema identifier of an updates survey. */
export const UPDATES_SCHEMA = "ehazlett.node.package-updates/v1" as const;
/** Schema identifier of an installed-packages list. */
export const INSTALLED_SCHEMA = "ehazlett.node.packages-installed/v1" as const;
/** Schema identifier of an upgrade record. */
export const UPGRADE_SCHEMA = "ehazlett.node.package-upgrade/v1" as const;

const ManagerKind = z.enum(["apt", "dnf", "brew"]);

const KindSchema = z.enum(["formula", "cask"]).optional().describe(
  "Homebrew only: formula or cask",
);

const UpdateSchema = z.object({
  name: z.string().min(1),
  arch: z.string().optional(),
  kind: KindSchema,
  currentVersion: z.string().nullable(),
  availableVersion: z.string().nullable(),
});

/** What has updates on one host. */
export const UpdatesSchema = z.object({
  schema: z.literal(UPDATES_SCHEMA),
  hostname: z.string().min(1),
  manager: ManagerKind,
  refreshed: z.boolean().describe(
    "Whether the index was refreshed first; false makes count a lower bound",
  ),
  refreshError: z.string().optional().describe("Why the refresh failed"),
  count: z.number().int().nonnegative(),
  updates: z.array(UpdateSchema),
  collectedAt: z.string().datetime(),
});

/** Everything installed on one host. */
export const InstalledSchema = z.object({
  schema: z.literal(INSTALLED_SCHEMA),
  hostname: z.string().min(1),
  manager: ManagerKind,
  count: z.number().int().nonnegative(),
  packages: z.array(z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    arch: z.string().optional(),
    kind: KindSchema,
  })),
  collectedAt: z.string().datetime(),
});

/** What an upgrade set out to do and what it left. */
export const UpgradeSchema = z.object({
  schema: z.literal(UPGRADE_SCHEMA),
  hostname: z.string().min(1),
  manager: ManagerKind,
  applied: z.boolean().describe(
    "true when the upgrade ran; false for a simulation without confirm",
  ),
  refreshed: z.boolean(),
  refreshError: z.string().optional(),
  requested: z.array(z.string()).describe(
    "Packages the upgrade set out to update",
  ),
  pending: z.array(UpdateSchema).describe(
    "Their updates, before the upgrade: what the manager would install now",
  ),
  deferred: z.array(UpdateSchema).describe(
    "Updates the manager would not install now: held, kept back, or phased (apt)",
  ),
  remaining: z.array(UpdateSchema).describe(
    "Of pending, what still has an update afterwards: it failed or was refused. Empty for a simulation",
  ),
  error: z.string().optional().describe("Why the upgrade command failed"),
  stillRunning: z.boolean().optional().describe(
    "The upgrade timed out and was left running; the host may still be changing",
  ),
  collectedAt: z.string().datetime(),
});

const GlobalArgsSchema = z.object({
  commandTimeoutMs: z.number().int().min(1000).max(300_000).default(60_000)
    .describe("Upper bound on each read"),
  refreshTimeoutMs: z.number().int().min(1000).max(1_800_000).default(300_000)
    .describe("Upper bound on an index refresh"),
  upgradeTimeoutMs: z.number().int().min(1000).max(7_200_000).default(3_600_000)
    .describe("Upper bound on an upgrade"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const RefreshArg = z.boolean().default(true).describe(
  "Refresh the package index first",
);
const CheckArgs = z.object({ refresh: RefreshArg });
const UpgradeArgs = z.object({
  refresh: RefreshArg,
  confirm: z.boolean().default(false).describe(
    "Must be true to install anything; otherwise the upgrade is simulated",
  ),
});

/** Everything the methods need from the machine. */
export type PackageHost = {
  os: string;
  hostname(): string;
  run: Runner;
  now(): Date;
};

/** The real machine this process runs on. */
export function livePackageHost(): PackageHost {
  const locale = commandLocale();
  return {
    os: Deno.build.os,
    hostname: () => Deno.hostname(),
    run: (cmd, args, t, opts): Promise<CommandResult> =>
      runCommand(cmd, args, t, locale, opts),
    now: () => new Date(),
  };
}

type Context = {
  globalArgs: GlobalArgs;
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

type Seam = { _host?: PackageHost };

async function setup(host: PackageHost, context: Context) {
  const g = context.globalArgs;
  const t = g.commandTimeoutMs;
  const [who, node] = await Promise.all([
    identity(host.run, t),
    nodeName(host.os, () => host.hostname(), host.run, t),
  ]);
  const manager = await detectManager(host.os, {
    run: host.run,
    who,
    readTimeoutMs: t,
    refreshTimeoutMs: g.refreshTimeoutMs,
    upgradeTimeoutMs: g.upgradeTimeoutMs,
  });
  if (instanceName(node) !== node) {
    context.logger.warning(
      "Host name {node} stored as instance {name}; hosts whose names differ only in these characters will collide",
      { node, name: instanceName(node) },
    );
  }
  return { node, manager };
}

/**
 * Refresh the index when asked. A refused or failed refresh is recorded, not
 * fatal: reads are never escalated, so a host without a sudoers rule can still
 * be surveyed — and is then marked as not refreshed.
 */
async function refresh(
  manager: Manager,
  wanted: boolean,
  node: string,
  context: Context,
): Promise<{ refreshed: boolean; refreshError?: string }> {
  if (!wanted) return { refreshed: false };
  try {
    await manager.refresh();
    return { refreshed: true };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    context.logger.warning(
      "Could not refresh the {manager} index on {node}; counts are a lower bound: {why}",
      { manager: manager.kind, node, why },
    );
    return {
      refreshed: false,
      refreshError: e instanceof PrivilegeError
        ? e.noSudo
          ? `sudo is not installed; install it and grant ${e.sudoersLine} (or exactly: ${e.exactLine})`
          : `no sudoers rule: grant ${e.sudoersLine} (or exactly: ${e.exactLine})`
        : why,
    };
  }
}

async function checkUpdates(
  args: z.infer<typeof CheckArgs>,
  host: PackageHost,
  context: Context,
) {
  const { node, manager } = await setup(host, context);
  const r = await refresh(manager, args.refresh, node, context);
  const updates = await manager.updates();
  const record = UpdatesSchema.parse({
    schema: UPDATES_SCHEMA,
    hostname: node,
    manager: manager.kind,
    ...r,
    count: updates.length,
    updates,
    collectedAt: host.now().toISOString(),
  });
  const handle = await context.writeResource(
    "updates",
    `${instanceName(node)}-updates`,
    record,
  );
  context.logger.info("{node}: {count} update(s) via {manager}{stale}", {
    node,
    count: updates.length,
    manager: manager.kind,
    stale: r.refreshed ? "" : " (index not refreshed)",
  });
  return { dataHandles: [handle] };
}

async function listInstalled(host: PackageHost, context: Context) {
  const { node, manager } = await setup(host, context);
  const packages = await manager.installed();
  const record = InstalledSchema.parse({
    schema: INSTALLED_SCHEMA,
    hostname: node,
    manager: manager.kind,
    count: packages.length,
    packages,
    collectedAt: host.now().toISOString(),
  });
  const handle = await context.writeResource(
    "installed",
    `${instanceName(node)}-installed`,
    record,
  );
  context.logger.info("{node}: {count} package(s) installed via {manager}", {
    node,
    count: packages.length,
    manager: manager.kind,
  });
  return { dataHandles: [handle] };
}

/** Of `pending`, those that still have an update in `after`. */
export function stillPending(pending: Update[], after: Update[]): Update[] {
  const left = new Map(after.map((u) => [packageKey(u), u]));
  return pending.flatMap((u) => {
    const now = left.get(packageKey(u));
    return now ? [now] : [];
  });
}

async function upgrade(
  args: z.infer<typeof UpgradeArgs>,
  host: PackageHost,
  context: Context,
) {
  const { node, manager } = await setup(host, context);
  const r = await refresh(manager, args.refresh, node, context);
  const offered = await manager.updates();
  // If the plan cannot be made (apt: unmet dependencies), what is on offer is
  // recorded as pending, with why, before failing: no record would read as
  // "not attempted".
  let pending: Update[];
  let planError: string | undefined;
  try {
    pending = await manager.planned(offered);
  } catch (e) {
    pending = offered;
    planError = `could not plan the upgrade: ${
      e instanceof Error ? e.message : String(e)
    }`;
  }
  const planned = new Set(pending.map(packageKey));
  const base = {
    schema: UPGRADE_SCHEMA,
    hostname: node,
    manager: manager.kind,
    ...r,
    requested: [...new Set(pending.map((u) => u.name))],
    pending,
    deferred: offered.filter((u) => !planned.has(packageKey(u))),
  };
  const instance = `${instanceName(node)}-upgrade`;
  const write = async (rest: Record<string, unknown>) =>
    await context.writeResource(
      "upgrade",
      instance,
      UpgradeSchema.parse({
        ...base,
        ...rest,
        collectedAt: host.now().toISOString(),
      }),
    );
  if (planError) {
    await write({
      applied: false,
      remaining: args.confirm ? pending : [],
      error: planError,
    });
    throw new Error(`upgrade on ${node}: ${planError}`);
  }
  if (!args.confirm) {
    const handle = await write({ applied: false, remaining: [] });
    context.logger.warning(
      "Simulated: {count} update(s) on {node} would be installed; pass confirm: true to install them",
      { count: pending.length, node },
    );
    return { dataHandles: [handle] };
  }
  if (pending.length === 0) {
    const handle = await write({ applied: true, remaining: [] });
    context.logger.info("{node}: nothing to upgrade{stale}{deferred}", {
      node,
      stale: r.refreshed ? "" : " (index not refreshed)",
      deferred: base.deferred.length
        ? `; ${base.deferred.length} held, kept back, or phased`
        : "",
    });
    return { dataHandles: [handle] };
  }
  context.logger.info("Upgrading {count} package(s) on {node} via {manager}", {
    count: pending.length,
    node,
    manager: manager.kind,
  });
  let error: string | undefined;
  let stillRunning = false;
  try {
    await manager.upgrade();
  } catch (e) {
    // Without the privilege nothing ran, and there is nothing to record.
    if (e instanceof PrivilegeError) throw e;
    if (e instanceof CommandTimeout && e.stillRunning) {
      stillRunning = true;
      error =
        `${e.message}; it may still be running as root and holding the package lock — check the host before running it again`;
    } else {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  // A failed upgrade may still have installed some packages; what is left is
  // the answer either way. If even that cannot be read, nothing is known to
  // have been installed.
  let remaining: Update[];
  try {
    // An upgrade still running holds the package lock and has installed an
    // unknown part; reading the index now would only wait on that lock.
    if (stillRunning) throw new Error("the upgrade is still running");
    remaining = stillPending(pending, await manager.updates());
  } catch (e) {
    remaining = pending;
    const why = `could not read what remains: ${
      e instanceof Error ? e.message : String(e)
    }`;
    error = error ? `${error}; ${why}` : why;
  }
  const handle = await write({
    applied: true,
    remaining,
    ...(error ? { error } : {}),
    ...(stillRunning ? { stillRunning } : {}),
  });
  if (error) {
    throw new Error(
      `upgrade on ${node} failed with ${remaining.length} of ${pending.length} update(s) not installed: ${error}`,
    );
  }
  if (remaining.length > 0) {
    context.logger.warning(
      "{node}: {remaining} of {count} update(s) not installed: {names}",
      {
        node,
        remaining: remaining.length,
        count: pending.length,
        names: remaining.map((u) => u.name).join(", "),
      },
    );
  } else {
    context.logger.info("{node}: installed {count} update(s)", {
      node,
      count: pending.length,
    });
  }
  return { dataHandles: [handle] };
}

/** The `@ehazlett/node/packages` model. */
export const model = {
  type: "@ehazlett/node/packages",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    updates: {
      description:
        "Packages with updates (ehazlett.node.package-updates/v1), instance <host>-updates",
      schema: UpdatesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    installed: {
      description:
        "Installed packages (ehazlett.node.packages-installed/v1), instance <host>-installed",
      schema: InstalledSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    upgrade: {
      description:
        "The last upgrade (ehazlett.node.package-upgrade/v1), instance <host>-upgrade",
      schema: UpgradeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    check_updates: {
      description:
        "List packages with updates, refreshing the index first unless refresh is false",
      arguments: CheckArgs,
      execute: (args: z.infer<typeof CheckArgs> & Seam, context: Context) =>
        checkUpdates(args, args._host ?? livePackageHost(), context),
    },
    list_installed: {
      description: "List every installed package and its version",
      arguments: z.object({}),
      execute: (args: Seam, context: Context) =>
        listInstalled(args._host ?? livePackageHost(), context),
    },
    upgrade: {
      description:
        "Install every available update (requires confirm: true; otherwise simulates)",
      arguments: UpgradeArgs,
      execute: (args: z.infer<typeof UpgradeArgs> & Seam, context: Context) =>
        upgrade(args, args._host ?? livePackageHost(), context),
    },
  },
};
