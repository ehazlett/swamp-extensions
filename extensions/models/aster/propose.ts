/**
 * `propose`: every check of a cluster spec (the spec's own rules, the Aster
 * size classes, the provider's catalog, the cluster's identity), and the
 * revision it makes. Checking and writing are apart, so an environment's
 * specs are all checked before any is written.
 */
import { z } from "npm:zod@4";
import { machineName } from "../provider/contract/contract.ts";
import {
  type AuthoritativeRecord,
  catalog,
  checkCatalog,
  desiredOf,
  digestOf,
  names,
  parseSpec,
  resolve,
  type Resolved,
  type RevisionRecord,
  revisionRecord,
  runRecord,
  type Sizes,
  type Spec,
  SpecError,
} from "./revision.ts";
import { sizeBehavior, sizeClass } from "./settings.ts";
import {
  authoritative,
  type Context,
  newest,
  newestOf,
  now,
  one,
  presentClusters,
  revisions,
  self,
} from "./store.ts";

const plannedCluster = z.object({ vmName: z.string().min(1) });

/**
 * The first revision of a cluster that already planned (one its operator
 * made): its environment and name are then fixed, so a wrong one would never
 * be right again. The serve machine's name says what they are.
 */
async function sameCluster(
  context: Context,
  cluster: string,
  s: { environment: string; name: string },
) {
  const plan = plannedCluster.safeParse(
    (await newestOf(context, cluster, "plan", "proposal"))?.attributes,
  );
  if (!plan.success) return;
  const vmName = await machineName({
    environment: s.environment,
    cluster: s.name,
    role: "serve",
    pool: "serve",
    ordinal: 0,
  });
  if (vmName !== plan.data.vmName) {
    throw new SpecError(
      `spec.environment and spec.name are not cluster ${cluster}'s: its ` +
        `serve is machine ${plan.data.vmName}`,
    );
  }
}

/**
 * The revision whose destroy finished last, 0 for none: what comes after it is
 * a new cluster of the same name. A destroy still open does not count, as its
 * machines may be there.
 */
async function destroyedRevision(
  context: Context,
  cluster: string,
  earlier: RevisionRecord[],
) {
  const absent = new Set(
    earlier.filter((r) => r.state === "absent").map((r) => r.revision),
  );
  if (absent.size === 0) return 0;
  const ended = [...(await newest(context, self(context), "run")).values()]
    .map((r) => runRecord.safeParse(r.attributes))
    .flatMap((r) =>
      r.success && r.data.cluster === cluster && r.data.kind === "destroy" &&
        r.data.status === "verified" && absent.has(r.data.revision)
        ? [r.data.revision]
        : []
    );
  return Math.max(0, ...ended);
}

/** The Aster size classes a spec names, from their `sizeClass` records. */
async function sizeClasses(context: Context, wanted: string[]) {
  const classes = new Map<string, Sizes>();
  for (const name of new Set(wanted)) {
    const found = await one(
      context,
      sizeBehavior(name),
      "sizeClass",
      "sizeClass",
      sizeClass,
    );
    if (found && found.name === name) {
      classes.set(name, {
        cpus: found.cpus,
        memoryMb: found.memoryMb,
        diskGb: found.diskGb,
      });
    }
  }
  return classes;
}

/** Machines are named by environment and cluster name: one cluster each. */
async function identityIsFree(
  context: Context,
  cluster: string,
  s: { environment: string; name: string },
) {
  const other = (await presentClusters(context)).find((r) =>
    r.cluster !== cluster && r.spec?.environment === s.environment &&
    r.spec.name === s.name
  );
  if (other) {
    throw new SpecError(
      `spec.environment and spec.name are cluster ${other.cluster}'s: two ` +
        `clusters of one name would claim the same machines`,
    );
  }
}

/** A checked spec, and the records it makes. Nothing is written yet. */
export interface Proposal {
  cluster: string;
  spec: Spec;
  /** Null when the spec is the authoritative revision's already. */
  record: RevisionRecord | null;
  authoritative: AuthoritativeRecord;
}

/** Every check of `propose`. Reads only. */
export async function checkProposal(
  input: { cluster: string; spec: unknown },
  context: Context,
): Promise<Proposal> {
  const s = parseSpec(input.spec);
  const named = [s.serve, ...s.workerPools].flatMap((x) =>
    "sizeClass" in x && x.sizeClass ? [x.sizeClass] : []
  );
  const resolved: Resolved = resolve(s, await sizeClasses(context, named));
  const caps = [...(await newest(context, s.provider, "capabilities")).values()]
    .toSorted((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      (b.version ?? 0) - (a.version ?? 0)
    )[0];
  if (!caps) {
    throw new SpecError(
      `catalog: provider ${s.provider} has no capabilities record (a ` +
        `provider behavior of that name answers \`swamp behavior run ` +
        `${s.provider} capabilities\`; aster-setup runs it)`,
    );
  }
  const offer = catalog.safeParse(caps.attributes);
  if (!offer.success) {
    throw new SpecError(
      `catalog: provider ${s.provider}'s capabilities record is not a catalog`,
    );
  }
  checkCatalog(resolved, s.provider, offer.data);

  const cluster = input.cluster;
  const earlier = await revisions(context, cluster);
  const gone = await destroyedRevision(context, cluster, earlier);
  const first = earlier.find((r) =>
    r.revision > gone && r.state === "present" && r.spec
  );
  if (first?.spec) {
    for (const field of ["environment", "name", "provider"] as const) {
      if (first.spec[field] !== s[field]) {
        throw new SpecError(
          `spec.${field} cannot change: revision ${first.revision} of ` +
            `cluster ${cluster} has ${String(first.spec[field])}`,
        );
      }
    }
  }
  if (!first && !gone) await sameCluster(context, cluster, s);
  await identityIsFree(context, cluster, s);
  const digest = await digestOf({ state: "present", spec: s });
  const current = await authoritative(context, cluster);
  const at = now();
  if (current && current.digest === digest) {
    // The same spec: no new revision.
    return { cluster, spec: s, record: null, authoritative: current };
  }
  const n = Math.max(0, ...earlier.map((r) => r.revision)) + 1;
  const record: RevisionRecord = revisionRecord.parse({
    cluster,
    revision: n,
    state: "present",
    spec: s,
    resolved,
    desired: desiredOf(s, resolved),
    digest,
    catalog: {
      provider: s.provider,
      limits: offer.data.limits,
      sizeClasses: offer.data.sizeClasses.map((c) => c.name),
    },
    previous: current?.revision ?? null,
    proposedAt: at,
  });
  const next: AuthoritativeRecord = {
    cluster,
    revision: n,
    digest,
    state: "present",
    since: at,
  };
  return { cluster, spec: s, record, authoritative: next };
}

/** Write what a checked proposal makes. */
export async function writeProposal(p: Proposal, context: Context) {
  const handles: unknown[] = [];
  if (p.record) {
    handles.push(
      await context.writeResource(
        "revision",
        names.revision(p.cluster, p.record.revision),
        p.record,
      ),
    );
  }
  handles.push(
    await context.writeResource(
      "authoritative",
      names.authoritative(p.cluster),
      p.authoritative,
    ),
  );
  return handles;
}

export async function propose(
  input: { cluster: string; spec: unknown },
  context: Context,
) {
  return await writeProposal(await checkProposal(input, context), context);
}
