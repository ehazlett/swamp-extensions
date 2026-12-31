/**
 * What `aster-setup` asks for, its defaults, and the pure decisions it makes:
 * which installed types are providers, whether the swamp build and the app
 * platform will do, and what is still missing. No I/O here.
 */
import { z } from "npm:zod@4";
import type { ThemesRecord } from "./themes.ts";
import type { ScheduleRecord } from "./schedule.ts";
import { PROVIDERS_BEHAVIOR } from "./provider_guide.ts";

/** The swamp build every @ehazlett package here is tested against. */
export const TESTED_BUILD = "20261213.225510.0-sha.9320de7f";

/**
 * The app platform the Aster app needs: `useAppLink` (1.11), above the
 * type-wide `methods:` entries (1.10) the wizard will use.
 */
export const REQUIRED_PLATFORM = "1.11";

/** The methods every provider has. A type with all of them is a provider. */
export const CONTRACT_METHODS = [
  "capabilities",
  "ensureMachine",
  "inspectMachine",
  "inspectOperation",
  "startMachine",
  "stopMachine",
  "deleteMachine",
  "setNetworkPaths",
] as const;

/** Behavior names Aster creates. Each starts with this. */
export const PREFIX = "aster-";
export const sizeBehavior = (name: string) => PREFIX + "size-" + name;
export const vaultBehavior = (purpose: string) => PREFIX + "vault-" + purpose;
export const KEY_POLICY_BEHAVIOR = PREFIX + "ssh-key-policy";

const lowerName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const behaviorName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const typeName = z.string().regex(
  /^@[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)+$/,
);
const vaultName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const count = z.int().positive();

/** CPU, memory and disk of a size class. */
export const sizeClassSettings = z.strictObject({
  cpus: count.max(1024),
  memoryMb: count.max(16 * 1024 * 1024),
  diskGb: count.max(1024 * 1024),
});
export const sizeClass = sizeClassSettings.extend({ name: lowerName });
export type SizeClass = z.infer<typeof sizeClass>;

/** What a vault holds for Aster. Each purpose gets one vault-reference behavior. */
export const VAULT_PURPOSES = [
  "ssh-keys",
  "join-tokens",
  "serve-secrets",
] as const;
export const vaultPurpose = z.enum(VAULT_PURPOSES);
export type VaultPurpose = z.infer<typeof vaultPurpose>;

/** A vault-reference behavior's settings: a vault by name, never a value. */
export const vaultRefSettings = z.strictObject({
  purpose: vaultPurpose,
  vault: vaultName,
});

/**
 * Where each cluster's SSH key lives. One Ed25519 key per cluster, in the
 * vault the `ssh-keys` reference names, under a key name made from the
 * pattern. The policy holds names only.
 */
export const keyPolicySettings = z.strictObject({
  scope: z.literal("cluster"),
  algorithm: z.literal("ed25519"),
  /** The vault-reference behavior whose vault holds the keys. */
  vaultRef: behaviorName,
  /** `{environment}` and `{cluster}` are replaced; nothing else may vary. */
  keyPattern: z.string().regex(/^[A-Za-z0-9_.{}-]{1,200}$/).refine(
    (p) =>
      p.includes("{cluster}") &&
      p.replace(/\{(environment|cluster)\}/g, "").match(/[{}]/) === null,
    { message: "keyPattern must name {cluster} and no other placeholder" },
  ),
});
export type KeyPolicy = z.infer<typeof keyPolicySettings>;

/** The key name a cluster's SSH key has under a policy. */
export function clusterKeyName(
  policy: KeyPolicy,
  environment: string,
  cluster: string,
) {
  return policy.keyPattern.replaceAll("{environment}", environment)
    .replaceAll("{cluster}", cluster);
}

/** One provider behavior to create: a name, its type and its settings. */
export const providerEntry = z.strictObject({
  name: behaviorName.refine((n) => !n.startsWith(PREFIX), {
    message: "provider names may not start with " + PREFIX,
  }),
  type: typeName,
  globalArguments: z.record(z.string(), z.unknown()).default({}),
});
export type ProviderEntry = z.infer<typeof providerEntry>;

export const DEFAULT_SIZE_CLASSES: SizeClass[] = [
  { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
  { name: "medium", cpus: 4, memoryMb: 8192, diskGb: 80 },
  { name: "large", cpus: 8, memoryMb: 16384, diskGb: 160 },
];
export const DEFAULT_VAULT = "aster";

const unique = <T>(key: (v: T) => string) => (list: T[]) =>
  new Set(list.map(key)).size === list.length;

/** The `ensure` method's arguments: everything setup creates. */
export const ensureArgs = z.object({
  providers: z.array(providerEntry).max(32).default([]).refine(
    unique((p: ProviderEntry) => p.name),
    { message: "provider names must be unique" },
  ),
  sizeClasses: z.array(sizeClass).min(1).max(32).default(DEFAULT_SIZE_CLASSES)
    .refine(unique((c: SizeClass) => c.name), {
      message: "size class names must be unique",
    }),
  /** The vault each purpose uses. Purposes left out use `aster`. */
  vaults: z.partialRecord(vaultPurpose, vaultName).default({}),
  keyPattern: keyPolicySettings.shape.keyPattern.default(
    "ssh-{environment}-{cluster}",
  ),
  /**
   * The cluster template's settings (`@ehazlett/aster/cluster-template`,
   * the Hub's settings each cluster the wizard makes gets). Empty: no
   * template, and the report says so. The template type checks them.
   */
  template: z.record(z.string(), z.unknown()).default({}),
  /**
   * Where `aster-providers` keeps what it makes: `stateRoot` and `vault`.
   * Left out: its own defaults.
   */
  connections: z.record(z.string(), z.unknown()).default({}),
});
export type EnsureArgs = z.infer<typeof ensureArgs>;

/** Every behavior Aster's own types need, from the arguments. */
export function ownBehaviors(args: EnsureArgs) {
  const sizes = args.sizeClasses.map(({ name, ...settings }) => ({
    kind: "size-class" as const,
    name: sizeBehavior(name),
    type: "@ehazlett/aster/size-class",
    method: "record",
    globalArguments: { name, ...settings } as Record<string, unknown>,
  }));
  const vaults = VAULT_PURPOSES.map((purpose) => ({
    kind: "vault-ref" as const,
    name: vaultBehavior(purpose),
    type: "@ehazlett/aster/vault-ref",
    method: "check",
    globalArguments: {
      purpose,
      vault: args.vaults[purpose] ?? DEFAULT_VAULT,
    } as Record<string, unknown>,
  }));
  const policy = {
    kind: "ssh-key-policy" as const,
    name: KEY_POLICY_BEHAVIOR,
    type: "@ehazlett/aster/ssh-key-policy",
    method: "record",
    globalArguments: keyPolicySettings.parse({
      scope: "cluster",
      algorithm: "ed25519",
      vaultRef: vaultBehavior("ssh-keys"),
      keyPattern: args.keyPattern,
    }) as Record<string, unknown>,
  };
  // Every cluster's desired revisions; the workflows also make it on first use.
  const revisions = {
    kind: "revisions" as const,
    name: REVISIONS_BEHAVIOR,
    type: "@ehazlett/aster/revisions",
    method: "summary",
    globalArguments: {} as Record<string, unknown>,
  };
  const template = Object.keys(args.template).length === 0 ? [] : [{
    kind: "cluster-template" as const,
    name: TEMPLATE_BEHAVIOR,
    type: "@ehazlett/aster/cluster-template",
    method: "check",
    globalArguments: args.template,
  }];
  // How to connect a provider, and those that are.
  const connections = {
    kind: "providers" as const,
    name: PROVIDERS_BEHAVIOR,
    type: "@ehazlett/aster/providers",
    method: "look",
    globalArguments: args.connections as Record<string, unknown>,
  };
  return [...sizes, ...vaults, policy, revisions, connections, ...template];
}

/** The behavior holding every cluster's desired revisions. */
export const REVISIONS_BEHAVIOR = "aster-revisions";
/** The Hub-wide cluster template the wizard creates clusters from. */
export const TEMPLATE_BEHAVIOR = "aster-cluster-template";

/** JSON with object keys sorted, so equal settings compare equal. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" +
      entries.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(
        ",",
      ) + "}";
  }
  return JSON.stringify(value);
}

/** A type is a provider when it has every contract method. */
export function isProvider(methods: string[]) {
  return CONTRACT_METHODS.every((m) => methods.includes(m));
}

const BUILD = /^(\d{8})\.(\d{6})\.(\d+)-sha\.([0-9a-f]{8})$/;

/** How a swamp build compares with the tested one. */
export function compareBuild(
  found: string,
  tested = TESTED_BUILD,
): "tested" | "newer" | "older" | "unknown" {
  if (found === tested) return "tested";
  const a = BUILD.exec(found);
  const b = BUILD.exec(tested);
  if (!a || !b) return "unknown";
  const key = (m: RegExpExecArray) => [m[1], m[2], m[3].padStart(6, "0")];
  const [x, y] = [key(a).join("."), key(b).join(".")];
  return x > y ? "newer" : x < y ? "older" : "unknown";
}

/** Whether platform `found` ("1.12") is at least `required` ("1.11"). */
export function platformAtLeast(found: string, required = REQUIRED_PLATFORM) {
  const parse = (v: string) => {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(v);
    return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
  };
  const f = parse(found);
  const r = parse(required);
  if (!f || !r) return false;
  return f[0] > r[0] || (f[0] === r[0] && f[1] >= r[1]);
}

/** Whether a size class fits in a provider's largest machine. */
export function fits(
  size: z.infer<typeof sizeClassSettings>,
  limits: z.infer<typeof sizeClassSettings>,
) {
  return size.cpus <= limits.cpus && size.memoryMb <= limits.memoryMb &&
    size.diskGb <= limits.diskGb;
}

// ---- Records ----

const line = z.string().regex(/^[^\r\n]{1,300}$/);

export const checksRecord = z.strictObject({
  build: z.strictObject({
    found: z.string().nullable(),
    tested: z.string(),
    status: z.enum(["tested", "newer", "older", "unknown"]),
  }),
  platform: z.strictObject({
    found: z.string().nullable(),
    required: z.string(),
    ok: z.boolean(),
  }),
  federation: z.strictObject({
    /** The role in serve.yaml, which a serve reads when it starts. */
    role: z.string().nullable(),
    ok: z.boolean(),
  }),
  checkedAt: z.iso.datetime(),
});
export type ChecksRecord = z.infer<typeof checksRecord>;

export const itemAction = z.enum([
  "created",
  /** Created, but its first method failed: its settings need a look. */
  "incomplete",
  "exists",
  "differs",
  "conflict",
  "skipped",
  "failed",
]);
export const ensureItem = z.strictObject({
  kind: z.enum([
    "provider",
    "size-class",
    "vault-ref",
    "ssh-key-policy",
    "revisions",
    "cluster-template",
    "providers",
  ]),
  name: z.string(),
  type: z.string(),
  action: itemAction,
  detail: line.optional(),
});
export type EnsureItem = z.infer<typeof ensureItem>;

export const providerType = z.strictObject({
  type: z.string(),
  /** Behaviors of this type, configured here or already present. */
  behaviors: z.array(z.string()),
  /** Its required global arguments, by name: what an entry must give. */
  requiredArguments: z.array(z.string()),
});

export const ensureRecord = z.strictObject({
  items: z.array(ensureItem),
  providerTypes: z.array(providerType),
  /** Which providers can make each size class, from their capabilities. */
  sizeFits: z.array(z.strictObject({
    sizeClass: z.string(),
    providers: z.array(z.string()),
  })),
  /**
   * Each provider behavior, and whether it gives clusters public addresses.
   * Absent in a record from before.
   */
  publicAddresses: z.array(z.strictObject({
    provider: z.string(),
    offered: z.boolean(),
  })).optional(),
  vaults: z.array(z.strictObject({
    purpose: vaultPurpose,
    vault: z.string(),
    exists: z.boolean(),
  })),
  ensuredAt: z.iso.datetime(),
});
export type EnsureRecord = z.infer<typeof ensureRecord>;

export const missingItem = z.strictObject({
  what: line,
  how: line,
});
export type MissingItem = z.infer<typeof missingItem>;

export const missingRecord = z.strictObject({
  complete: z.boolean(),
  items: z.array(missingItem),
  /** Steps setup prints and never takes. */
  manualSteps: z.array(line),
  reportedAt: z.iso.datetime(),
});
export type MissingRecord = z.infer<typeof missingRecord>;

/** The steps that turn this serve into a Hub. Setup never takes them. */
export function roleSteps(): string[] {
  return [
    "Set `federation.role: hub` in .swamp/serve.yaml (serve.yaml version 2).",
    "Restart the serve: it reads the federation role only when it starts.",
  ];
}

/** What is still missing, from the latest checks and ensure records. */
export function missing(
  checks: ChecksRecord | null,
  ensure: EnsureRecord | null,
  /** null: the themes method has not run; undefined: not asked about. */
  themes?: ThemesRecord | null,
  schedule?: ScheduleRecord | null,
): { items: MissingItem[]; manualSteps: string[] } {
  const items: MissingItem[] = [];
  const manualSteps: string[] = [];
  if (!checks) {
    items.push({ what: "No checks yet", how: "Run aster-setup" });
  } else {
    if (checks.build.status === "older" || checks.build.status === "unknown") {
      items.push({
        what: "swamp build " + (checks.build.found ?? "unknown") +
          " is not the tested build or newer",
        how: "Install swamp " + checks.build.tested + " or newer",
      });
    }
    if (!checks.platform.ok) {
      items.push({
        what: "App platform " + (checks.platform.found ?? "unknown") +
          " is below " + checks.platform.required,
        how: "Upgrade swamp to a build whose apps reach platform " +
          checks.platform.required,
      });
    }
    if (!checks.federation.ok) {
      items.push({
        what: "Federation role is " + (checks.federation.role ?? "none") +
          ", not hub",
        how: "Manual: set federation.role: hub and restart the serve",
      });
      manualSteps.push(...roleSteps());
    }
  }
  if (themes === null) {
    items.push({
      what: "No dashboard themes written yet",
      how: "Run aster-setup",
    });
  }
  for (const t of themes?.items ?? []) {
    if (t.action !== "kept" && t.action !== "skipped") continue;
    items.push({
      what: "Theme " + t.id + ": " + t.action +
        (t.detail ? " (" + t.detail + ")" : ""),
      how: t.action === "kept"
        ? "Optional: Aster leaves it as it is; move it aside and run aster-setup again for Aster's " +
          t.label
        : "Optional: remove a theme folder from dashboard-themes/ and run aster-setup again",
    });
  }
  if (schedule?.action === "kept" || schedule?.action === "refused") {
    items.push({
      what: "Scheduled drift report: " + schedule.action + " (" +
        schedule.detail + ")",
      how: schedule.action === "kept"
        ? "Edit " + schedule.file +
          " yourself, or move it aside and run aster-setup again"
        : 'Run aster-setup again with a schedule such as "0 6 * * *"',
    });
  }
  if (schedule?.schedule) {
    manualSteps.push(
      "The drift report is scheduled (" + schedule.schedule + "): it runs " +
        "only on a serve that takes schedules (no `schedule: false` in " +
        ".swamp/serve.yaml).",
    );
  }
  if (!ensure) {
    items.push({ what: "Nothing ensured yet", how: "Run aster-setup" });
    return { items, manualSteps };
  }
  for (const item of ensure.items) {
    if (item.action === "created" || item.action === "exists") continue;
    items.push({
      what: item.kind + " " + item.name + ": " + item.action +
        (item.detail ? " (" + item.detail + ")" : ""),
      how: item.action === "differs"
        ? "Setup leaves it as it is; change it with swamp behavior edit, or pass the settings it has"
        : item.action === "conflict"
        ? "Rename it, or pick another name for setup"
        : item.action === "skipped"
        ? "Pull the provider package, then run aster-setup again"
        : item.action === "incomplete"
        ? "Check its settings, then run its method again: swamp behavior run " +
          item.name
        : "Fix the cause, then run aster-setup again",
    });
  }
  if (!ensure.items.some((i) => i.kind === "cluster-template")) {
    items.push({
      what:
        "No cluster template: the app can show clusters but not create them",
      how: "Run aster-setup with a template input (the aster README, " +
        "Cluster template)",
    });
  }
  const providers = ensure.providerTypes.filter((t) => t.behaviors.length > 0);
  if (providers.length === 0) {
    items.push({
      what: "No provider: Aster has nowhere to make machines",
      how: "Connect one: the providers record of " + PROVIDERS_BEHAVIOR +
        " has the commands, and a prompt for an agent (the aster README, " +
        "Connecting a provider)",
    });
  }
  for (const t of ensure.providerTypes) {
    if (t.behaviors.length > 0 || providers.length === 0) continue;
    items.push({
      what: "Installed provider type " + t.type + " has no behavior",
      how: "Optional: add a providers entry with " +
        (t.requiredArguments.join(", ") || "its settings"),
    });
  }
  for (const s of ensure.sizeFits) {
    if (providers.length > 0 && s.providers.length === 0) {
      items.push({
        what: "No provider can make size class " + s.sizeClass,
        how: "Add a provider whose limits cover it, or change the class",
      });
    }
  }
  // Nothing is missing without them: most clusters need none.
  const addresses = ensure.publicAddresses ?? [];
  if (addresses.length > 0 && !addresses.some((a) => a.offered)) {
    manualSteps.push(
      "Optional, for clusters with a public address: none of " +
        addresses.map((a) => a.provider).join(", ") +
        " offers one now. See the provider's README for what it needs, then " +
        "run aster-setup again.",
    );
  }
  const seen = new Set<string>();
  for (const v of ensure.vaults) {
    if (!v.exists && !seen.has(v.vault)) {
      seen.add(v.vault);
      items.push({
        what: "Vault " + v.vault + " does not exist (" +
          ensure.vaults.filter((x) => x.vault === v.vault).map((x) => x.purpose)
            .join(", ") +
          ")",
        how: "Create it: swamp vault create <backend> " + v.vault,
      });
    }
  }
  return { items, manualSteps };
}
