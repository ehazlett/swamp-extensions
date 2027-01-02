/**
 * What the methods of `aster-revisions` read: the method context, and the
 * newest record of a spec, a name or a cluster's revision.
 */
import { z } from "npm:zod@4";
import {
  authoritativeRecord,
  names,
  type RevisionRecord,
  revisionRecord,
  SpecError,
} from "./revision.ts";

export interface DataRecord {
  name: string;
  version?: number;
  createdAt?: string;
  attributes: Record<string, unknown>;
}
export interface Context {
  repoDir?: string;
  definition: { name: string };
  vaultService?: {
    get(vault: string, key: string): Promise<string>;
    put(vault: string, key: string, value: string): Promise<void>;
  };
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
  deleteResource?(name: string): Promise<void>;
  readModelData(behavior: string, spec?: string): Promise<DataRecord[]>;
}

export const now = () => new Date().toISOString();

/** The newest version of each record of a spec, by name. */
export async function newest(context: Context, behavior: string, spec: string) {
  const found = new Map<string, DataRecord>();
  for (const r of await context.readModelData(behavior, spec)) {
    const had = found.get(r.name);
    if (!had || (r.version ?? 0) > (had.version ?? 0)) found.set(r.name, r);
  }
  return found;
}

export async function one<T>(
  context: Context,
  behavior: string,
  spec: string,
  name: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const r = (await newest(context, behavior, spec)).get(name);
  if (!r) return null;
  const parsed = schema.safeParse(r.attributes);
  return parsed.success ? parsed.data : null;
}

/**
 * Why a cluster's plan method failed in this run, as the cluster recorded it.
 * Never another run's reason: without one of this run, where to look.
 */
export async function planFailure(
  context: Context,
  cluster: string,
  method: "plan" | "scalePlan" | "rotatePlan",
  run: string,
) {
  const own = run
    ? (await context.readModelData(cluster, "failure"))
      .map((r) => r.attributes)
      .findLast((a) => a.run === run && a.method === method)
    : undefined;
  return typeof own?.reason === "string" && own.reason
    ? own.reason.slice(0, 200)
    : "the cluster made no plan: read the run's plan step";
}

export const self = (context: Context) => context.definition.name;

export async function revisions(context: Context, cluster: string) {
  const all: RevisionRecord[] = [];
  for (const r of (await newest(context, self(context), "revision")).values()) {
    const parsed = revisionRecord.safeParse(r.attributes);
    if (parsed.success && parsed.data.cluster === cluster) {
      all.push(parsed.data);
    }
  }
  return all.toSorted((a, b) => a.revision - b.revision);
}

export const authoritative = (context: Context, cluster: string) =>
  one(
    context,
    self(context),
    "authoritative",
    names.authoritative(cluster),
    authoritativeRecord,
  );

export async function revisionOf(context: Context, cluster: string, n: number) {
  const found = await one(
    context,
    self(context),
    "revision",
    names.revision(cluster, n),
    revisionRecord,
  );
  if (!found) throw new SpecError(`cluster ${cluster} has no revision ${n}`);
  return found;
}

/** The newest record of one name of a behavior's spec, by time. */
export async function newestOf(
  context: Context,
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

/**
 * The phase records of one apply of a cluster, oldest first, and the one
 * that says how it ended: finalize's when there is one, else the last.
 */
export async function applyPhases(
  context: Context,
  cluster: string,
  run: string,
) {
  const phases = [...(await newest(context, cluster, "apply")).values()]
    .filter((p) => p.attributes.applyRunId === run)
    .toSorted((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  return {
    phases,
    last: phases.find((p) => p.name === "finalize-" + run) ?? phases.at(-1),
  };
}

/** The authoritative revision of every cluster that is present, by name. */
export async function presentClusters(
  context: Context,
): Promise<RevisionRecord[]> {
  const written = await newest(context, self(context), "revision");
  const found: RevisionRecord[] = [];
  for (
    const r of (await newest(context, self(context), "authoritative")).values()
  ) {
    const a = authoritativeRecord.safeParse(r.attributes);
    if (!a.success || a.data.state !== "present") continue;
    const revision = revisionRecord.safeParse(
      written.get(names.revision(a.data.cluster, a.data.revision))?.attributes,
    );
    if (revision.success) found.push(revision.data);
  }
  return found.toSorted((a, b) => a.cluster.localeCompare(b.cluster));
}
