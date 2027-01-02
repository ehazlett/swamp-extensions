/**
 * `@ehazlett/aster/cluster-template`: how a cluster is created from the
 * wizard. One behavior, `aster-cluster-template`, holds the Hub-wide
 * settings a cluster needs and no spec holds (the Hub, its federation
 * behavior and vault, the shared member token, where each cluster's TLS
 * files go, the worker layout, the operator entry of each provider). Its
 * `create` makes the `@ehazlett/swamp/cluster` behavior of a cluster from
 * the cluster's authoritative revision, through `runModel` by type: the app
 * never needs a grant to create behaviors. `certify` (run by
 * `aster-revisions`, which every Aster workflow has) gives the member
 * certificate the address the provider reports for the serve's machine.
 * Validation stays in the behaviors: the revision's in `propose`, the
 * cluster's in its `initialize`.
 */
import { z } from "npm:zod@4";
import { keyProblem, keyScopes } from "../swamp/cluster/club_key.ts";
import { destroyedBefore } from "../swamp/cluster/destroyed.ts";
import { type Runner, spawnRunner, swampJson } from "./cli.ts";
import { fleetCommand, SSH_TYPE } from "./provider_guide.ts";
import { connectionOf, PROVIDERS_BEHAVIOR } from "./providers.ts";
import {
  authoritativeRecord,
  names,
  revisionRecord,
  SpecError,
} from "./revision.ts";
import { purgeArgs, purgeClusters, purgedRecord } from "./purge.ts";
import {
  certificateAddresses,
  memberCa,
  memberCertificate,
  signedBy,
} from "./tls.ts";

/** Tests replace these. */
export const io: { runner: Runner; scopes: typeof keyScopes } = {
  runner: spawnRunner,
  scopes: keyScopes,
};

export const CLUSTER_TYPE = "@ehazlett/swamp/cluster";
export const REVISIONS = "aster-revisions";
export const TEMPLATE = "aster-cluster-template";

const behaviorName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const vaultRef = z.strictObject({ vault: behaviorName, key: z.string() });
/** A cluster the template makes. */
const clusterName = z.string().regex(
  /^[a-z][a-z0-9-]{0,40}$/,
  "a cluster made from the template needs a lowercase name of at most 41 characters",
);

/** The template's settings: the Hub's, the same for every cluster. */
export const templateSettings = z.object({
  /** Each cluster's state directory is `<stateRoot>/<cluster>`. */
  stateRoot: z.string().regex(/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/).max(160),
  /** A real Hub (this swamp), or the simulation (a loopback Hub). */
  live: z.boolean().default(false),
  /** The Hub's origin as members reach it. */
  hub: z.string().min(1).max(260),
  hubName: z.string().min(1).max(41),
  /** Live only: the Hub's federation behavior and its join-token vault. */
  federation: z.object({ behavior: behaviorName, vault: behaviorName })
    .optional(),
  /** Where the serve lives on a member (serve's generic names when not set). */
  layout: z.record(z.string(), z.unknown()).optional(),
  /** Worker pools: the worker behavior and its settings. */
  workers: z.record(z.string(), z.unknown()).optional(),
  /** The shared member token: the vault keys of `club` and `signin`. */
  memberToken: z.object({ club: vaultRef, signin: vaultRef }),
  /** The vault each cluster's TLS files go into (`<cluster>-key`, ...). */
  tlsVault: behaviorName,
  /** The release profiles (`stable`: the pinned build). */
  profiles: z.record(z.string(), z.string()),
  /**
   * The operator entry of each provider behavior a cluster may use, by the
   * provider behavior's name, as the cluster README has them. One that was
   * connected with `aster-providers` needs none.
   */
  providers: z.record(behaviorName, z.record(z.string(), z.unknown()))
    .default({}),
});
export type TemplateSettings = z.infer<typeof templateSettings>;

/** `cluster-<cluster>`: a cluster the template made, and its TLS files. */
export const madeRecord = z.strictObject({
  cluster: behaviorName,
  stateDir: z.string(),
  member: z.string(),
  revision: z.int().positive(),
  provider: behaviorName,
  /** `created`: made now. `exists`: the same cluster was there already. */
  status: z.enum(["created", "exists"]),
  tls: z.strictObject({
    vault: behaviorName,
    /** `created`: the CA and certificate were made now. `kept`: they were there. */
    action: z.enum(["created", "kept"]),
  }),
  createdAt: z.string(),
});
export type MadeRecord = z.infer<typeof madeRecord>;

/** `certify-<cluster>`: what `certify` did with the member certificate. */
export const certifyRecord = z.strictObject({
  cluster: behaviorName,
  /**
   * `issued`: a new certificate names `address`. `kept`: it already did.
   * `skipped`: the template did not make this cluster. `waiting`: no address
   * yet. `failed`: read `reason`.
   */
  status: z.enum(["issued", "kept", "skipped", "waiting", "failed"]),
  address: z.string().nullable(),
  reason: z.string().max(200),
  certifiedAt: z.string(),
});
export type CertifyRecord = z.infer<typeof certifyRecord>;

interface DataRecord {
  name: string;
  version?: number;
  createdAt?: string;
  attributes: Record<string, unknown>;
}
interface Vaults {
  get(vault: string, key: string): Promise<string>;
  put(vault: string, key: string, value: string): Promise<void>;
  delete?(vault: string, key: string): Promise<void>;
}
export interface Context {
  repoDir: string;
  globalArgs: unknown;
  definition: { name: string };
  vaultService?: Vaults;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
  deleteResource?(name: string): Promise<void>;
  readModelData(behavior: string, spec?: string): Promise<DataRecord[]>;
  runModel?: (options: {
    modelType: string;
    name: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    | { ok: true; resources: { name: string }[] }
    | { ok: false; error: { message: string } }
  >;
}

const now = () => new Date().toISOString();

export async function newest(
  context: Pick<Context, "readModelData">,
  behavior: string,
  spec: string,
  name: string,
) {
  return (await context.readModelData(behavior, spec))
    .filter((r) => r.name === name)
    .toSorted((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      (b.version ?? 0) - (a.version ?? 0)
    )[0];
}

export function vaults(context: Pick<Context, "vaultService">): Vaults {
  if (!context.vaultService) {
    throw new SpecError(
      "no vault service: run this method on the Hub, locally or on its serve",
    );
  }
  return context.vaultService;
}

export async function held(v: Vaults, vault: string, key: string) {
  try {
    return await v.get(vault, key);
  } catch {
    return null;
  }
}

/** The vault keys of a cluster's TLS files. */
export const tlsKeys = (cluster: string) => ({
  key: cluster + "-key",
  cert: cluster + "-cert",
  ca: cluster + "-ca",
  /** Aster's own: the CA's key, to issue the certificate again. Never delivered. */
  caKey: cluster + "-ca-key",
});

/**
 * Make the cluster's CA, key and certificate unless its CA is there. A CA
 * without its key, or a certificate it did not sign, is refused: someone
 * else's files are never replaced.
 */
async function ensureTls(
  v: Vaults,
  vault: string,
  cluster: string,
): Promise<"created" | "kept"> {
  const k = tlsKeys(cluster);
  const [ca, caKey, cert, key] = await Promise.all([
    held(v, vault, k.ca),
    held(v, vault, k.caKey),
    held(v, vault, k.cert),
    held(v, vault, k.key),
  ]);
  if (ca === null && caKey === null && cert === null && key === null) {
    const made = await memberCa(cluster);
    const leaf = await memberCertificate(made, []);
    await v.put(vault, k.caKey, made.key);
    await v.put(vault, k.ca, made.certificate);
    await v.put(vault, k.key, leaf.key);
    await v.put(vault, k.cert, leaf.certificate);
    return "created";
  }
  if (!ca || !caKey || !cert || !key) {
    throw new SpecError(
      `tls: vault ${vault} has some of cluster ${cluster}'s TLS keys and not ` +
        `others; Aster replaces none it did not make`,
    );
  }
  if (!await signedBy(cert, ca).catch(() => false)) {
    throw new SpecError(
      `tls: ${cluster}-cert in vault ${vault} is not signed by ${cluster}-ca`,
    );
  }
  return "kept";
}

const behaviorGet = z.object({
  type: z.string(),
  globalArguments: z.record(z.string(), z.unknown()).default({}),
});

/** The behavior of that name, or null when this swamp has none. */
async function existing(context: Pick<Context, "repoDir">, name: string) {
  try {
    return behaviorGet.parse(
      await swampJson(io.runner, context.repoDir, ["behavior", "get", name]),
    );
  } catch {
    return null;
  }
}

/**
 * The member name of a new cluster. The Hub keeps a behavior of its own by each
 * member's name, also of one that was removed, and swamp makes no cluster by a
 * name some behavior has. No cluster name has a `_`, so the two never meet.
 */
export const memberOf = (cluster: string, nth = 1) =>
  // The Hub takes a member's name once: the next cluster of a name has another.
  cluster + (nth === 1 ? "_member" : "_m" + nth);

/**
 * The member name of the cluster at this state directory: the one it was made
 * with, or a new one when there is none or it was destroyed.
 */
async function memberAt(stateDir: string, cluster: string): Promise<string> {
  const file = async (name: string) =>
    JSON.parse(await Deno.readTextFile(`${stateDir}/${name}.json`));
  let ended = 0;
  try {
    const { member } = z.object({ member: z.string() }).parse(
      await file("config"),
    );
    const { data } = z.object({
      data: z.object({ destroyed: z.boolean().optional() }),
    }).parse(await file("controller"));
    if (!data.destroyed) return member;
    ended = 1;
  } catch {
    // None yet, or no whole one: `initialize` says which.
  }
  return memberOf(cluster, await destroyedBefore(stateDir) + ended + 1);
}

/** Refuse a name that a behavior of another type has. */
function requireFree(cluster: string, type: string | undefined) {
  if (!type || type === CLUSTER_TYPE) return;
  throw new SpecError(
    type === "swamp/serve-member"
      ? `the name ${cluster} is taken by the Hub's record of a member called ` +
        `${cluster}: use another name, or delete the record of a removed ` +
        `member with swamp behavior delete ${cluster}`
      : `the name ${cluster} is taken by a behavior of type ${type}: use ` +
        `another name`,
  );
}

/**
 * Before a spec is recorded: each cluster's name is free, or is a cluster's
 * already. A cluster refused later would stay as desired state only.
 */
export async function checkNames(
  input: { clusters: string[] },
  context: Pick<Context, "repoDir">,
) {
  for (const cluster of input.clusters) {
    requireFree(cluster, (await existing(context, cluster))?.type);
  }
  return namesRecord.parse({ clusters: input.clusters, checkedAt: now() });
}

/** The authoritative revision of a cluster, which must be present. */
async function presentRevision(context: Context, cluster: string) {
  const a = authoritativeRecord.safeParse(
    (await newest(
      context,
      REVISIONS,
      "authoritative",
      names.authoritative(cluster),
    ))?.attributes,
  );
  if (!a.success) {
    throw new SpecError(
      `cluster ${cluster} has no revision: propose one first`,
    );
  }
  const r = revisionRecord.safeParse(
    (await newest(
      context,
      REVISIONS,
      "revision",
      names.revision(cluster, a.data.revision),
    ))?.attributes,
  );
  if (!r.success || r.data.state !== "present" || !r.data.desired) {
    throw new SpecError(
      `cluster ${cluster}'s authoritative revision is not present: only a ` +
        `present revision makes a cluster`,
    );
  }
  return r.data;
}

/** Make the cluster's behavior from its authoritative revision. */
export async function create(
  input: { cluster: string },
  context: Context,
): Promise<MadeRecord> {
  const t = templateSettings.parse(context.globalArgs);
  const named = clusterName.safeParse(input.cluster);
  if (!named.success) throw new SpecError(named.error.issues[0].message);
  const cluster = named.data;
  const r = await presentRevision(context, cluster);
  const provider = String(r.desired!.provider);
  // The operator's own entry, else what connecting the provider wrote.
  const connection = t.providers[provider]
    ? null
    : await connectionOf(context, provider);
  const entry = t.providers[provider] ?? connection?.entry;
  if (!entry) {
    throw new SpecError(
      `provider ${provider} is not connected: connect it with ` +
        `${PROVIDERS_BEHAVIOR}, or add an entry to ${TEMPLATE}'s providers`,
    );
  }
  if (
    connection &&
    (await existing(context, connection.fleet))?.type !== SSH_TYPE
  ) {
    throw new SpecError(
      `provider ${provider} has no SSH fleet yet. Make it with: ` +
        fleetCommand(provider, null),
    );
  }
  const stateDir = t.stateRoot + "/" + cluster;
  const found = await existing(context, cluster);
  requireFree(cluster, found?.type);
  if (found) {
    if (found.globalArguments.stateDir !== stateDir) {
      throw new SpecError(
        `cluster ${cluster} exists and the template did not make it ` +
          `(its state directory is not ${stateDir})`,
      );
    }
  }
  const member = await memberAt(stateDir, cluster);
  const v = vaults(context);
  const tls = await ensureTls(v, t.tlsVault, cluster);
  const k = tlsKeys(cluster);
  const settings = {
    live: t.live,
    hub: t.hub,
    hubName: t.hubName,
    member,
    ...t.layout ? { layout: t.layout } : {},
    sources: {
      club: t.memberToken.club,
      signin: t.memberToken.signin,
      key: { vault: t.tlsVault, key: k.key },
      cert: { vault: t.tlsVault, key: k.cert },
      ca: { vault: t.tlsVault, key: k.ca },
    },
    ...t.federation ? { federation: t.federation } : {},
    ...t.workers ? { workers: t.workers } : {},
  };
  const operator = {
    profiles: t.profiles,
    providers: { [provider]: { behavior: provider, ...entry } },
  };
  if (!context.runModel) {
    throw new SpecError("runModel is not available: run on the orchestrator");
  }
  const result = await context.runModel({
    modelType: CLUSTER_TYPE,
    name: cluster,
    method: "initialize",
    arguments: { stateDir, settings, desired: r.desired!, operator },
  });
  if (!result.ok) {
    throw new SpecError(
      "cluster initialize: " +
        (result.error.message.split("\n")[0] || "failed").slice(0, 160),
    );
  }
  const init = z.object({
    status: z.enum(["created", "exists", "refused"]),
    reason: z.string(),
  }).safeParse(
    (await newest(context, cluster, "initialization", "initialization"))
      ?.attributes,
  );
  if (!init.success) {
    throw new SpecError("cluster initialize wrote no initialization record");
  }
  if (init.data.status === "refused") {
    throw new SpecError("cluster: " + init.data.reason);
  }
  return madeRecord.parse({
    cluster,
    stateDir,
    member,
    revision: r.revision,
    provider,
    status: init.data.status,
    tls: { vault: t.tlsVault, action: tls },
    createdAt: now(),
  });
}

const machineView = z.object({
  name: z.string(),
  addresses: z.array(z.string()),
});
const planView = z.object({ vmName: z.string().min(1) });

/** The first IPv4 address that is not loopback, as the cluster picks it. */
export function memberAddress(addresses: string[]) {
  return addresses.find((a) =>
    /^\d{1,3}(\.\d{1,3}){3}$/.test(a) && a !== "0.0.0.0" &&
    !a.startsWith("127.")
  ) ?? null;
}

/**
 * Give the member certificate the address the provider reports for the
 * serve's machine, before serve delivers it: issued again (same CA, a new
 * key) when it does not name it. A cluster the template did not make is
 * left alone. Never throws: a failure is a record, and the apply goes on.
 */
export async function certify(
  input: { cluster: string },
  context: Pick<Context, "readModelData" | "vaultService">,
): Promise<CertifyRecord> {
  const { cluster } = input;
  const base = { cluster, address: null, reason: "", certifiedAt: now() };
  try {
    const made = madeRecord.safeParse(
      (await newest(context, TEMPLATE, "cluster", "cluster-" + cluster))
        ?.attributes,
    );
    if (!made.success) {
      return { ...base, status: "skipped", reason: "not made by the template" };
    }
    // The serve's machine name: the newest apply record's (ensure just
    // wrote one), else the cluster's plan.
    const named = [
      ...(await context.readModelData(cluster, "apply")),
      ...(await context.readModelData(cluster, "plan")),
    ].toSorted((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
      .map((r) => planView.safeParse(r.attributes))
      .find((p) => p.success);
    if (!named?.success) {
      return { ...base, status: "waiting", reason: "the cluster has no plan" };
    }
    const plan = named;
    const machine = (await context.readModelData(made.data.provider, "machine"))
      .map((m) => machineView.safeParse(m.attributes))
      .filter((m) => m.success && m.data.name === plan.data.vmName)
      .map((m) => m.data!)
      .at(-1);
    const address = machine ? memberAddress(machine.addresses) : null;
    if (!address) {
      return {
        ...base,
        status: "waiting",
        reason: "the provider reports no address for " + plan.data.vmName,
      };
    }
    const vault = made.data.tls.vault;
    const v = vaults(context);
    const k = tlsKeys(cluster);
    const cert = await v.get(vault, k.cert);
    if (certificateAddresses(cert).includes(address)) {
      return { ...base, address, status: "kept" };
    }
    const leaf = await memberCertificate({
      certificate: await v.get(vault, k.ca),
      key: await v.get(vault, k.caKey),
    }, [address]);
    await v.put(vault, k.key, leaf.key);
    await v.put(vault, k.cert, leaf.certificate);
    return { ...base, address, status: "issued" };
  } catch (error) {
    return {
      ...base,
      status: "failed",
      reason: (error instanceof Error ? error.message : "failed").split("\n")[0]
        .slice(0, 200),
    };
  }
}

/** `environment-<environment>`: what `createEnvironment` did, by cluster. */
export const environmentMadeRecord = z.strictObject({
  environment: behaviorName,
  clusters: z.array(z.strictObject({
    cluster: behaviorName,
    status: z.enum(["created", "exists", "refused"]),
    reason: z.string().max(200),
  })),
  /** The refused ones, as `selectEnvironment` takes them. */
  refused: z.array(z.strictObject({
    cluster: behaviorName,
    reason: z.string().max(200),
  })),
  createdAt: z.string(),
});

/**
 * `create` for several clusters in one call. One that is refused says why
 * and stops no other. Writes each made cluster's record as `create` does.
 */
export async function createEnvironment(
  input: { environment: string; clusters: string[] },
  context: Context,
) {
  const handles: unknown[] = [];
  const clusters: z.infer<typeof environmentMadeRecord>["clusters"] = [];
  for (const cluster of new Set(input.clusters)) {
    try {
      const made = await create({ cluster }, context);
      handles.push(
        await context.writeResource("cluster", "cluster-" + cluster, made),
      );
      clusters.push({ cluster, status: made.status, reason: "" });
    } catch (error) {
      clusters.push({
        cluster,
        status: "refused",
        reason: (error instanceof Error ? error.message : "failed")
          .split("\n")[0].slice(0, 200),
      });
    }
  }
  const record = environmentMadeRecord.parse({
    environment: input.environment,
    clusters,
    refused: clusters.filter((c) => c.status === "refused")
      .map(({ cluster, reason }) => ({ cluster, reason })),
    createdAt: now(),
  });
  handles.push(
    await context.writeResource(
      "environment",
      "environment-" + input.environment,
      record,
    ),
  );
  return handles;
}

/**
 * The build the template's `stable` profile names, for a cluster the template
 * made: what its upgrade goes to. Null for any other cluster, whose own
 * operator says it.
 */
export async function stableBuild(
  cluster: string,
  context: Pick<Context, "readModelData" | "repoDir">,
): Promise<string | null> {
  const made = madeRecord.safeParse(
    (await newest(context, TEMPLATE, "cluster", "cluster-" + cluster))
      ?.attributes,
  );
  if (!made.success) return null;
  const t = z.object({ profiles: z.object({ stable: z.string() }) }).safeParse(
    (await existing(context, TEMPLATE))?.globalArguments,
  );
  if (!t.success) {
    throw new SpecError(
      `${TEMPLATE} names no stable build: give the build to upgrade to`,
    );
  }
  return t.data.profiles.stable;
}

const clusterArg = z.object({ cluster: behaviorName });

/** `names`: the names `checkNames` found free, or a cluster's. */
export const namesRecord = z.strictObject({
  clusters: z.array(behaviorName),
  checkedAt: z.string(),
});

/** `check`: what the template refers to, and whether it is there. */
export const checkRecord = z.strictObject({
  ok: z.boolean(),
  problems: z.array(z.string().max(200)),
  providers: z.array(behaviorName),
  checkedAt: z.string(),
});

/**
 * Check what the template refers to: each provider behavior has a
 * capabilities record, and the vaults it names exist (when this swamp
 * lists its vaults).
 */
export async function check(context: Context) {
  const t = templateSettings.parse(context.globalArgs);
  const problems: string[] = [];
  for (const name of Object.keys(t.providers)) {
    if ((await context.readModelData(name, "capabilities")).length === 0) {
      problems.push(
        "provider " + name + " has no capabilities record: create it, or " +
          "run swamp behavior run " + name + " capabilities",
      );
    }
  }
  const listed = (context.vaultService as { getVaultNames?: () => string[] })
    ?.getVaultNames?.();
  if (listed) {
    const wanted = new Set([
      t.tlsVault,
      t.memberToken.club.vault,
      t.memberToken.signin.vault,
      ...t.federation ? [t.federation.vault] : [],
    ]);
    for (const v of wanted) {
      if (!listed.includes(v)) problems.push("vault " + v + " does not exist");
    }
  }
  if (t.live && !t.federation) {
    problems.push("live needs the Hub's federation behavior");
  }
  return checkRecord.parse({
    ok: problems.length === 0,
    problems,
    providers: Object.keys(t.providers).sort(),
    checkedAt: now(),
  });
}

/** `key`: whether the shared Swamp Club key will do for a public address. */
export const keyRecord = z.strictObject({
  /** `unknown`: Swamp Club gave no answer to go by. */
  status: z.enum(["fits", "refused", "unknown"]),
  reason: z.string().max(200),
  /** Where a new key goes. Never the key. */
  club: vaultRef,
  signin: vaultRef,
  checkedAt: z.string(),
});

/** Ask Swamp Club what the shared key may do, before a cluster is made. */
export async function checkKey(context: Context) {
  const { memberToken } = templateSettings.parse(context.globalArgs);
  const { vault, key } = memberToken.club;
  const value = (await held(vaults(context), vault, key))?.trim();
  const scopes = value ? await io.scopes(value) : undefined;
  const reason = !value
    ? `vault ${vault} gives no shared Swamp Club key (${key})`
    : scopes === undefined
    ? "Swamp Club gave no answer about the shared key"
    : keyProblem(scopes);
  return keyRecord.parse({
    status: !reason
      ? "fits"
      : value && scopes === undefined
      ? "unknown"
      : "refused",
    reason: (reason ?? "").slice(0, 200),
    ...memberToken,
    checkedAt: now(),
  });
}

export const model = {
  type: "@ehazlett/aster/cluster-template",
  version: "2027.01.01.1",
  upgrades: [{
    toVersion: "2026.12.22.1",
    description: "Global arguments unchanged (createEnvironment)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.29.1",
    description: "Global arguments unchanged (checkNames)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.29.2",
    description:
      "Global arguments unchanged (a destroyed cluster's name again)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.31.1",
    description: "Global arguments unchanged (connected providers)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2027.01.01.1",
    description: "Global arguments unchanged (purge)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  globalArguments: templateSettings,
  resources: {
    check: {
      description: "What the template refers to, and whether it is there",
      schema: checkRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    key: {
      description:
        "Whether the shared Swamp Club key will do for a public address",
      schema: keyRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    names: {
      description: "The cluster names checkNames found free",
      schema: namesRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    cluster: {
      description: "A cluster the template made, and its TLS files",
      schema: madeRecord,
      lifetime: "infinite" as const,
      garbageCollection: 25,
    },
    purged: {
      description: "Which destroyed clusters the last purge cleared",
      schema: purgedRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    environment: {
      description: "What createEnvironment did with each cluster",
      schema: environmentMadeRecord,
      lifetime: "infinite" as const,
      garbageCollection: 25,
    },
  },
  methods: {
    check: {
      description:
        "Check what the template refers to: each provider's capabilities " +
        "record and the vaults it names. Reads only",
      arguments: z.object({}),
      async execute(_: unknown, context: Context) {
        return {
          dataHandles: [
            await context.writeResource("check", "check", await check(context)),
          ],
        };
      },
    },
    checkKey: {
      description:
        "Ask Swamp Club whether the shared key has the scopes a public " +
        "address needs. Changes nothing, and never shows the key",
      arguments: z.object({}),
      async execute(_: unknown, context: Context) {
        return {
          dataHandles: [
            await context.writeResource("key", "key", await checkKey(context)),
          ],
        };
      },
    },
    checkNames: {
      description:
        "Refuse a new cluster's name that another behavior has, before its " +
        "spec is recorded. A cluster's own name is fine",
      arguments: z.object({ clusters: z.array(behaviorName).min(1) }),
      async execute(args: { clusters: string[] }, context: Context) {
        return {
          dataHandles: [
            await context.writeResource(
              "names",
              "names",
              await checkNames(args, context),
            ),
          ],
        };
      },
    },
    create: {
      description:
        "Create a cluster's @ehazlett/swamp/cluster behavior from its " +
        "authoritative revision and the template's Hub settings, with its " +
        "member TLS files; the same cluster again changes nothing",
      arguments: clusterArg,
      async execute(args: { cluster: string }, context: Context) {
        const record = await create(clusterArg.parse(args), context);
        return {
          dataHandles: [
            await context.writeResource(
              "cluster",
              "cluster-" + record.cluster,
              record,
            ),
          ],
        };
      },
    },
    purge: {
      description:
        "Delete what is left of destroyed clusters: each one's own records, " +
        "the vault keys made for it and its state directory. One " +
        "that is not destroyed, or has kept backups unless they are to go, " +
        "is refused and stops no other. Aster's own records of them stay: " +
        "the purge of aster-revisions",
      arguments: purgeArgs,
      async execute(args: z.infer<typeof purgeArgs>, context: Context) {
        return {
          dataHandles: [
            await context.writeResource(
              "purged",
              "purged",
              await purgeClusters(args, context),
            ),
          ],
        };
      },
    },
    createEnvironment: {
      description:
        "create for several clusters of an environment in one call: one that " +
        "is refused says why in the record and stops no other",
      arguments: z.object({
        environment: behaviorName,
        clusters: z.array(behaviorName).min(1),
      }),
      async execute(
        args: { environment: string; clusters: string[] },
        context: Context,
      ) {
        return { dataHandles: await createEnvironment(args, context) };
      },
    },
  },
};
