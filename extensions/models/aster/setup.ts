/**
 * `@ehazlett/aster/setup`: the methods of the `@ehazlett/aster/aster-setup`
 * workflow. `check` reads the swamp build, the app platform and the federation
 * role. `ensure` creates what Aster needs and changes nothing that exists.
 * `report` writes what is still missing. Nothing here restarts a serve or
 * edits serve.yaml. See README.md.
 */
import { z } from "npm:zod@4";
import { mapLimited, type Runner, spawnRunner, swampJson } from "./cli.ts";
import {
  canonical,
  type ChecksRecord,
  checksRecord,
  compareBuild,
  type EnsureArgs,
  ensureArgs,
  type EnsureItem,
  type EnsureRecord,
  ensureRecord,
  fits,
  isProvider,
  missing,
  missingRecord,
  ownBehaviors,
  platformAtLeast,
  REQUIRED_PLATFORM,
  sizeClassSettings,
  TESTED_BUILD,
  VAULT_PURPOSES,
} from "./settings.ts";
import { vaultNames } from "./vault_ref.ts";
import { installThemes, themesRecord } from "./themes.ts";
import { installSchedule, scheduleArgs, scheduleRecord } from "./schedule.ts";

type Handle = { name: string };
interface DataRecord {
  name: string;
  attributes: Record<string, unknown>;
}
export interface Context {
  repoDir: string;
  definition: { name: string };
  logger: { info(message: string, props?: Record<string, unknown>): void };
  vaultService?: { getVaultNames?: () => string[] };
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
  readModelData(behavior: string, spec?: string): Promise<DataRecord[]>;
  runModel?: (options: {
    modelType: string;
    name: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    { ok: true; resources: Handle[] } | {
      ok: false;
      error: { message: string };
    }
  >;
}

/** Tests replace the runner. */
export const io: { runner: Runner } = { runner: spawnRunner };

const fingerprint = z.object({
  fingerprint: z.object({
    swampVersion: z.string(),
    federationRole: z.string(),
  }),
});

/** The app platform this swamp build serves: what `swamp app init` writes. */
async function appPlatform(): Promise<string | null> {
  const dir = await Deno.makeTempDir({ prefix: "aster-platform-" });
  try {
    await swampJson(io.runner, dir, [
      "repo",
      "init",
      "probe",
      "--tool",
      "none",
      "--no-vault",
    ]);
    const out = await swampJson(io.runner, dir + "/probe", [
      "app",
      "init",
      "@aster-setup/platform-probe",
    ]);
    const parsed = z.object({ platform: z.string() }).safeParse(out);
    return parsed.success ? parsed.data.platform : null;
  } catch {
    return null;
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

export async function runChecks(context: Context): Promise<ChecksRecord> {
  let found: string | null = null;
  let role: string | null = null;
  try {
    const fp = fingerprint.parse(
      await swampJson(io.runner, context.repoDir, ["serve", "fingerprint"]),
    );
    found = fp.fingerprint.swampVersion;
    role = fp.fingerprint.federationRole;
  } catch {
    // Unknown: reported as missing.
  }
  const platform = await appPlatform();
  return checksRecord.parse({
    build: {
      found,
      tested: TESTED_BUILD,
      status: found ? compareBuild(found) : "unknown",
    },
    platform: {
      found: platform,
      required: REQUIRED_PLATFORM,
      ok: platform !== null && platformAtLeast(platform),
    },
    federation: { role, ok: role === "hub" },
    checkedAt: new Date().toISOString(),
  });
}

const typeList = z.object({
  results: z.array(z.object({ normalized: z.string() })),
});
const typeDescription = z.object({
  methods: z.array(z.object({ name: z.string() })),
  globalArguments: z.object({ required: z.array(z.string()).optional() })
    .optional(),
});
const behaviorList = z.object({
  results: z.array(z.object({ name: z.string(), type: z.string() })),
});
const behaviorGet = z.object({
  type: z.string(),
  globalArguments: z.record(z.string(), z.unknown()).default({}),
});

export interface ProviderType {
  type: string;
  requiredArguments: string[];
}

/** Aster's own types. Its providers are named under it, but are packages. */
const ownType = (type: string) =>
  type.startsWith("@ehazlett/aster/") &&
  !type.startsWith("@ehazlett/aster/provider/");

/** Every installed type with all the contract's methods. Aster's own aside. */
export async function providerTypes(cwd: string): Promise<ProviderType[]> {
  const listed = typeList.parse(
    await swampJson(io.runner, cwd, ["behavior", "type", "search"]),
  );
  const candidates = [...new Set(listed.results.map((r) => r.normalized))]
    .filter((t) => t.startsWith("@") && !ownType(t))
    .sort();
  const described = await mapLimited(candidates, 6, async (type) => {
    try {
      const d = typeDescription.parse(
        await swampJson(io.runner, cwd, [
          "behavior",
          "type",
          "describe",
          type,
          "--compact",
        ]),
      );
      return isProvider(d.methods.map((m) => m.name))
        ? { type, requiredArguments: d.globalArguments?.required ?? [] }
        : null;
    } catch {
      return null;
    }
  });
  return described.filter((d): d is ProviderType => d !== null);
}

/** Behaviors this swamp has: name to type. */
export async function behaviors(cwd: string) {
  const listed = behaviorList.parse(
    await swampJson(io.runner, cwd, ["behavior", "list"]),
  );
  return new Map(listed.results.map((r) => [r.name, r.type]));
}

async function settingsOf(cwd: string, name: string) {
  return behaviorGet.parse(
    await swampJson(io.runner, cwd, ["behavior", "get", name]),
  ).globalArguments;
}

/** One fixed line from a failure: its first line, cut short. */
export function brief(message: string) {
  const first = message.split("\n")[0].replace(/\s+/g, " ").trim();
  return (first || "failed").slice(0, 200);
}

/**
 * Create one behavior through `runModel` by type, which saves its definition
 * with these settings and runs `method` once. An existing one is compared and
 * left as it is.
 */
async function ensureOne(
  context: Context,
  existing: Map<string, string>,
  want: {
    kind: EnsureItem["kind"];
    name: string;
    type: string;
    method: string;
    globalArguments: Record<string, unknown>;
  },
): Promise<EnsureItem> {
  const base = { kind: want.kind, name: want.name, type: want.type };
  const has = existing.get(want.name);
  if (has !== undefined) {
    if (has !== want.type) {
      return { ...base, action: "conflict", detail: "it has type " + has };
    }
    const settings = await settingsOf(context.repoDir, want.name);
    return canonical(settings) === canonical(want.globalArguments)
      ? { ...base, action: "exists" }
      : { ...base, action: "differs", detail: "its settings differ" };
  }
  if (!context.runModel) {
    return { ...base, action: "failed", detail: "runModel is not available" };
  }
  const result = await context.runModel({
    modelType: want.type,
    name: want.name,
    method: want.method,
    arguments: want.globalArguments,
  });
  if (!result.ok) {
    // runModel saves the definition before it runs the method.
    const saved = (await behaviors(context.repoDir)).get(want.name);
    if (saved === want.type) existing.set(want.name, want.type);
    return {
      ...base,
      action: saved === want.type ? "incomplete" : "failed",
      detail: want.method + ": " + brief(result.error.message),
    };
  }
  existing.set(want.name, want.type);
  return { ...base, action: "created" };
}

const limits = z.object({ limits: sizeClassSettings });
const features = z.object({ features: z.array(z.string()) });

export async function runEnsure(
  args: EnsureArgs,
  context: Context,
): Promise<EnsureRecord> {
  const cwd = context.repoDir;
  const installed = await providerTypes(cwd);
  const existing = await behaviors(cwd);
  const items: EnsureItem[] = [];

  for (const entry of args.providers) {
    const known = installed.find((t) => t.type === entry.type);
    if (!known) {
      items.push({
        kind: "provider",
        name: entry.name,
        type: entry.type,
        action: "skipped",
        detail: "no installed provider type " + entry.type,
      });
      continue;
    }
    items.push(
      await ensureOne(context, existing, {
        kind: "provider",
        name: entry.name,
        type: entry.type,
        method: "capabilities",
        globalArguments: entry.globalArguments,
      }),
    );
  }
  for (const own of ownBehaviors(args)) {
    items.push(await ensureOne(context, existing, own));
  }

  // Every provider behavior here, configured by setup or not.
  const providerBehaviors = [...existing].filter(([, type]) =>
    installed.some((t) => t.type === type)
  ).map(([name]) => name).sort();

  // Each provider's limits, from its latest capabilities record.
  const offered = new Map<string, z.infer<typeof sizeClassSettings>>();
  const publicAddresses: { provider: string; offered: boolean }[] = [];
  for (const name of providerBehaviors) {
    const [record] = await context.readModelData(name, "capabilities");
    const parsed = limits.safeParse(record?.attributes);
    if (parsed.success) offered.set(name, parsed.data.limits);
    const has = features.safeParse(record?.attributes);
    if (has.success) {
      publicAddresses.push({
        provider: name,
        offered: has.data.features.includes("public-address"),
      });
    }
  }
  const sizeFits = args.sizeClasses.map((c) => ({
    sizeClass: c.name,
    providers: [...offered].filter(([, l]) => fits(c, l)).map(([n]) => n),
  }));

  const names = vaultNames(context);
  const vaults = VAULT_PURPOSES.map((purpose) => {
    const vault = args.vaults[purpose] ?? "aster";
    return { purpose, vault, exists: names ? names.has(vault) : false };
  });

  return ensureRecord.parse({
    items,
    providerTypes: installed.map((t) => ({
      type: t.type,
      behaviors: providerBehaviors.filter((n) => existing.get(n) === t.type),
      requiredArguments: t.requiredArguments,
    })),
    sizeFits,
    publicAddresses,
    vaults,
    ensuredAt: new Date().toISOString(),
  });
}

async function latest<T>(
  context: Context,
  spec: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const [record] = await context.readModelData(context.definition.name, spec);
  const parsed = schema.safeParse(record?.attributes);
  return parsed.success ? parsed.data : null;
}

export const model = {
  type: "@ehazlett/aster/setup",
  version: "2026.12.31.1",
  // No global arguments to carry: an aster-setup made by an earlier version
  // (2026.12.18.1 on a live Hub) stays usable, not stranded.
  upgrades: [{
    toVersion: "2026.12.21.1",
    description: "No global arguments",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.23.1",
    description: "No global arguments (schedule)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.24.1",
    description: "No global arguments (public addresses)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.31.1",
    description: "Creates aster-providers. No settings change",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  globalArguments: z.object({}),
  reports: ["@ehazlett/aster/setup-report"],
  resources: {
    checks: {
      description: "The swamp build, app platform and federation role",
      schema: checksRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    ensure: {
      description: "What setup created, found, or left as it was",
      schema: ensureRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    themes: {
      description:
        "Which packaged dashboard themes were written into the repo, and which were kept",
      schema: themesRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    schedule: {
      description:
        "Whether this repo has Aster's scheduled drift report, and what setup did with it",
      schema: scheduleRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    missing: {
      description: "What is still missing, and the manual steps",
      schema: missingRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    check: {
      description:
        "Read the swamp build, the app platform and the federation role",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const value = await runChecks(context);
        return {
          dataHandles: [await context.writeResource("checks", "checks", value)],
        };
      },
    },
    ensure: {
      description:
        "Create the provider, size-class and vault-reference behaviors and the SSH key policy; change none that exists",
      arguments: ensureArgs,
      async execute(args: unknown, context: Context) {
        const value = await runEnsure(ensureArgs.parse(args), context);
        for (const item of value.items) {
          context.logger.info("{kind} {name}: {action}", { ...item });
        }
        return {
          dataHandles: [await context.writeResource("ensure", "ensure", value)],
        };
      },
    },
    themes: {
      description:
        "Write Aster's packaged dashboard themes into this repo's dashboard-themes/, keeping any theme someone else wrote; never sets default or locked",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const value = await installThemes(context.repoDir);
        for (const item of value.items) {
          context.logger.info("theme {id}: {action}", { ...item });
        }
        return {
          dataHandles: [await context.writeResource("themes", "themes", value)],
        };
      },
    },
    schedule: {
      description:
        "Write, change or remove this repo's scheduled drift report " +
        "(refreshSchedule: a cron expression, or off; empty leaves it as it " +
        "is). It only observes: nothing repairs or rotates on a schedule",
      arguments: scheduleArgs,
      async execute(args: unknown, context: Context) {
        const { refreshSchedule } = scheduleArgs.parse(args);
        const value = await installSchedule(context.repoDir, refreshSchedule);
        context.logger.info("scheduled drift report: {action}", { ...value });
        return {
          dataHandles: [
            await context.writeResource("schedule", "schedule", value),
          ],
        };
      },
    },
    report: {
      description: "Write what is still missing, and the manual steps",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const { items, manualSteps } = missing(
          await latest(context, "checks", checksRecord),
          await latest(context, "ensure", ensureRecord),
          await latest(context, "themes", themesRecord),
          await latest(context, "schedule", scheduleRecord),
        );
        for (const item of items) {
          context.logger.info("missing: {what}. {how}", { ...item });
        }
        for (const step of manualSteps) {
          context.logger.info("manual step: {step}", { step });
        }
        const value = missingRecord.parse({
          complete: items.length === 0,
          items,
          manualSteps,
          reportedAt: new Date().toISOString(),
        });
        return {
          dataHandles: [
            await context.writeResource("missing", "missing", value),
          ],
        };
      },
    },
  },
};
