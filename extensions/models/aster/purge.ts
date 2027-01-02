/**
 * Deleting what is left of destroyed clusters, for aster-cluster-purge. In two
 * steps, as the records are of two behaviors: the cluster template's `purge`
 * removes the cluster's own records, the vault keys made for it and what is in
 * its state directory; then `purge` of aster-revisions removes what Aster
 * recorded of it, which is what lists it. Stopped in between, a cluster is
 * listed still, and the same call again goes on.
 */
import { z } from "npm:zod@4";
import { clearRemains, remainsOf } from "../swamp/cluster/destroyed.ts";
import { behaviorType } from "./cli.ts";
import {
  authoritativeRecord,
  behaviorName,
  names,
  runRecord,
  SpecError,
} from "./revision.ts";
import {
  CLUSTER_TYPE,
  type Context as TemplateContext,
  held,
  io,
  madeRecord,
  newest as newestRecord,
  REVISIONS,
  TEMPLATE,
  templateSettings,
  tlsKeys,
  vaults,
} from "./template.ts";

const brief = (error: unknown) =>
  (error instanceof Error ? error.message : "failed").split("\n")[0]
    .slice(0, 200);

export const purgeArgs = z.object({
  clusters: z.array(behaviorName).min(1).max(100),
  /** Delete the backups that a destroy kept, too. */
  backups: z.boolean().default(false),
  /** One with kept backups is left listed, and is no failure. */
  leaveBackups: z.boolean().default(false),
});

const refusedClusters = z.array(z.strictObject({
  cluster: behaviorName,
  reason: z.string().max(200),
}));

/** `purged`: what the last `purge` of either behavior did. */
export const purgedRecord = z.strictObject({
  /** Nothing of these is left there. */
  cleared: z.array(behaviorName),
  refused: refusedClusters,
  /** Left as they are, for their kept backups, as was asked. */
  left: z.array(behaviorName).default([]),
  at: z.string(),
});
export type PurgedRecord = z.infer<typeof purgedRecord>;

type Reads = Pick<TemplateContext, "readModelData">;
interface Says {
  logger?: { info(message: string, props?: Record<string, unknown>): void };
}

/** Which one is next. The app's progress bar reads "<n> of <total>" in it. */
const say = (c: Says, what: string, cluster: string, n: number, of: number) =>
  c.logger?.info("Deleting the " + what + " of {cluster}, {n} of {of}", {
    cluster,
    n,
    of,
  });

/** Refuse a cluster unless it is to be absent and its destroy has finished. */
async function requireGone(cluster: string, context: Reads) {
  const a = authoritativeRecord.safeParse(
    (await newestRecord(
      context,
      REVISIONS,
      "authoritative",
      names.authoritative(cluster),
    ))?.attributes,
  );
  if (!a.success) {
    throw new SpecError("there is no such cluster");
  }
  if (a.data.state !== "absent") {
    throw new SpecError("it is not destroyed: destroy it first");
  }
  const runs = new Map<string, z.infer<typeof runRecord>>();
  for (
    const r of (await context.readModelData(REVISIONS, "run")).toSorted((
      x,
      y,
    ) => (x.version ?? 0) - (y.version ?? 0))
  ) {
    const run = runRecord.safeParse(r.attributes);
    if (run.success && run.data.cluster === cluster) runs.set(r.name, run.data);
  }
  // A cancelled run says `running` for ever: only the newest one counts.
  const last = [...runs.values()]
    .toSorted((x, y) => x.startedAt.localeCompare(y.startedAt)).at(-1);
  if (last && (last.kind !== "destroy" || last.status !== "verified")) {
    throw new SpecError("its destroy has not finished");
  }
}

/** Have the Hub list a destroyed cluster's member no more. */
async function forgetMember(name: string, member: string, c: TemplateContext) {
  if (!c.runModel) {
    throw new SpecError("runModel is not available: run on the orchestrator");
  }
  const r = await c.runModel({
    modelType: "@ehazlett/swamp/federation",
    name,
    method: "forgetMember",
    arguments: { member },
  });
  if (!r.ok) throw new SpecError("the Hub's member: " + r.error.message);
}

/** False: it was left, for its kept backups. */
async function clear(
  cluster: string,
  { backups, leaveBackups }: { backups: boolean; leaveBackups: boolean },
  c: TemplateContext,
): Promise<boolean> {
  const t = templateSettings.parse(c.globalArgs);
  await requireGone(cluster, c);
  const type = await behaviorType(io.runner, c.repoDir, cluster);
  const made = madeRecord.safeParse(
    (await newestRecord(c, TEMPLATE, "cluster", "cluster-" + cluster))
      ?.attributes,
  );
  // Files and keys go only where this template made them.
  if (made.success) {
    const { stateDir, tls } = made.data;
    if (!stateDir.endsWith("/" + cluster)) {
      throw new SpecError("its state directory is not one of the template's");
    }
    const left = await remainsOf(stateDir);
    // First: the Hub lists them, whatever becomes of the backups.
    if (t.federation) {
      for (const member of left.members) {
        await forgetMember(t.federation.behavior, member, c);
      }
    }
    if (left.backups && !backups) {
      if (leaveBackups) return false;
      throw new SpecError(
        `it has ${left.backups} kept backup${left.backups === 1 ? "" : "s"}: ` +
          `choose to delete them too`,
      );
    }
    const v = vaults(c);
    const shared = t.federation?.vault ?? t.tlsVault;
    for (
      const [vault, key] of [
        ...Object.values(tlsKeys(cluster)).map((k) => [tls.vault, k]),
        ...left.members.flatMap((m) => [
          [shared, "backup-" + m],
          [shared, "trust-" + m],
        ]),
      ]
    ) {
      if (await held(v, vault, key) === null) continue;
      if (!v.delete) throw new SpecError("the vault deletes no key here");
      await v.delete(vault, key);
    }
  }
  // Before its directory goes: the cluster reads there that it is destroyed. A
  // behavior of another type took the name since, and is not the cluster's.
  if (type === CLUSTER_TYPE) {
    if (!c.runModel) {
      throw new SpecError("runModel is not available: run on the orchestrator");
    }
    const r = await c.runModel({
      modelType: CLUSTER_TYPE,
      name: cluster,
      method: "forget",
      arguments: {},
    });
    if (!r.ok) throw new SpecError("cluster: " + r.error.message);
  }
  if (made.success) await clearRemains(made.data.stateDir);
  await c.deleteResource?.("cluster-" + cluster);
  return true;
}

/** The template's part. One cluster that is refused stops no other. */
export async function purgeClusters(
  input: z.input<typeof purgeArgs>,
  context: TemplateContext & Says,
): Promise<PurgedRecord> {
  const { clusters: asked, ...keep } = purgeArgs.parse(input);
  const clusters = [...new Set(asked)];
  const cleared: string[] = [];
  const left: string[] = [];
  const refused: PurgedRecord["refused"] = [];
  for (const [i, cluster] of clusters.entries()) {
    say(context, "keys and files", cluster, i + 1, clusters.length);
    try {
      (await clear(cluster, keep, context) ? cleared : left).push(cluster);
    } catch (error) {
      refused.push({ cluster, reason: brief(error) });
    }
  }
  return purgedRecord.parse({
    cleared,
    refused,
    left,
    at: new Date().toISOString(),
  });
}

export const forgetArgs = z.object({
  /** The ones the template cleared. */
  clusters: z.array(behaviorName).max(100),
  /** The ones it refused: said again as this method's error, at the end. */
  refused: refusedClusters.default([]),
});

/** What of aster-revisions is one cluster's, and not an environment's. */
const SPECS = [
  "revision",
  "authoritative",
  "staged",
  "plan",
  "run",
  "observation",
  "review",
  "destroyPlan",
  "target",
  "certify",
];

/** What aster-revisions keeps of an environment as a whole. */
const ENVIRONMENT_SPECS = [
  "environmentProposal",
  "environmentPlan",
  "environmentRun",
];

/**
 * The records of environments that no cluster's revision names any more. An
 * environment is no thing of its own: only these would still list it.
 */
async function emptyEnvironments(context: Reads, gone: Set<string>) {
  const named = new Set<unknown>();
  for (const r of await context.readModelData(REVISIONS, "revision")) {
    if (gone.has(String(r.attributes.cluster))) continue;
    named.add(
      (r.attributes.spec as { environment?: string } | null)?.environment,
    );
  }
  const found = new Set<string>();
  for (const spec of ENVIRONMENT_SPECS) {
    for (const r of await context.readModelData(REVISIONS, spec)) {
      if (!named.has(r.attributes.environment)) found.add(r.name);
    }
  }
  return found;
}

/**
 * The part of aster-revisions: after it, the cluster is not listed, nor is an
 * environment that has none left.
 */
export async function forgetClusters(
  input: z.input<typeof forgetArgs>,
  context: Reads & Says & { deleteResource?(name: string): Promise<void> },
): Promise<PurgedRecord> {
  const { refused: before, ...rest } = forgetArgs.parse(input);
  const clusters = [...new Set(rest.clusters)];
  if (!context.deleteResource) {
    throw new SpecError("records cannot be deleted here");
  }
  const cleared: string[] = [];
  const refused = [...before];
  // Once for all of them: this behavior's lock is held, so none is written.
  const read = new Map<string, ReturnType<Reads["readModelData"]>>();
  const own = (spec: string) => {
    const rows = read.get(spec) ?? context.readModelData(REVISIONS, spec);
    read.set(spec, rows);
    return rows;
  };
  const once: Reads = {
    readModelData: (behavior, spec) =>
      behavior === REVISIONS && spec
        ? own(spec)
        : context.readModelData(behavior, spec),
  };
  for (const [i, cluster] of clusters.entries()) {
    say(context, "records", cluster, i + 1, clusters.length);
    try {
      await requireGone(cluster, once);
      // Without these it could not be told that it is destroyed.
      const held = await context.readModelData(cluster, "initialization");
      if (held.length) throw new SpecError("its own records are still there");
      const last = names.authoritative(cluster);
      const its = new Set<string>();
      for (const spec of SPECS) {
        for (const r of await own(spec)) {
          if (r.attributes.cluster === cluster) its.add(r.name);
        }
      }
      // What lists it goes last: stopped here, it can be asked for again.
      its.delete(last);
      for (const name of its) await context.deleteResource(name);
      await context.deleteResource(last);
      cleared.push(cluster);
    } catch (error) {
      refused.push({ cluster, reason: brief(error) });
    }
  }
  for (const name of await emptyEnvironments(once, new Set(cleared))) {
    await context.deleteResource(name);
  }
  return purgedRecord.parse({
    cleared,
    refused,
    at: new Date().toISOString(),
  });
}

/** The refused ones as one error, or null. */
export const refusalOf = (r: PurgedRecord) =>
  r.refused.length
    ? "not deleted: " +
      r.refused.map((x) => `${x.cluster} (${x.reason})`).join("; ")
    : null;
