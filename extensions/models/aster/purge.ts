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
  at: z.string(),
});
export type PurgedRecord = z.infer<typeof purgedRecord>;

type Reads = Pick<TemplateContext, "readModelData">;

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

async function clear(cluster: string, backups: boolean, c: TemplateContext) {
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
    if (left.backups && !backups) {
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
}

/** The template's part. One cluster that is refused stops no other. */
export async function purgeClusters(
  input: z.input<typeof purgeArgs>,
  context: TemplateContext,
): Promise<PurgedRecord> {
  const { clusters, backups } = purgeArgs.parse(input);
  const cleared: string[] = [];
  const refused: PurgedRecord["refused"] = [];
  for (const cluster of new Set(clusters)) {
    try {
      await clear(cluster, backups, context);
      cleared.push(cluster);
    } catch (error) {
      refused.push({ cluster, reason: brief(error) });
    }
  }
  return purgedRecord.parse({
    cleared,
    refused,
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

/** The part of aster-revisions: after it, the cluster is not listed. */
export async function forgetClusters(
  input: z.input<typeof forgetArgs>,
  context: Reads & { deleteResource?(name: string): Promise<void> },
): Promise<PurgedRecord> {
  const { clusters, refused: before } = forgetArgs.parse(input);
  if (!context.deleteResource) {
    throw new SpecError("records cannot be deleted here");
  }
  const cleared: string[] = [];
  const refused = [...before];
  for (const cluster of new Set(clusters)) {
    try {
      await requireGone(cluster, context);
      // Without these it could not be told that it is destroyed.
      const held = await context.readModelData(cluster, "initialization");
      if (held.length) throw new SpecError("its own records are still there");
      const last = names.authoritative(cluster);
      const own = new Set<string>();
      for (const spec of SPECS) {
        for (const r of await context.readModelData(REVISIONS, spec)) {
          if (r.attributes.cluster === cluster) own.add(r.name);
        }
      }
      // What lists it goes last: stopped here, it can be asked for again.
      own.delete(last);
      for (const name of own) await context.deleteResource(name);
      await context.deleteResource(last);
      cleared.push(cluster);
    } catch (error) {
      refused.push({ cluster, reason: brief(error) });
    }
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
