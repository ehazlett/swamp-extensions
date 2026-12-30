/**
 * Worker pools: one replica's machine through the provider, then its worker
 * through the `@ehazlett/swamp/worker` behavior the cluster's settings name,
 * and the independent measurement of each worker machine over SSH.
 *
 * Each replica is its own method execution (`worker`, one apply workflow
 * slot): swamp allows 100 `runModel` calls in one method, and one replica
 * takes about 50 (its machine, then the worker package's own SSH calls).
 */
import { z } from "npm:zod@4";
import {
  callShared,
  type Machine,
  type MachineIdentity,
  type MachineResources,
  type OperationHandle,
  type SshTarget,
  sshTarget,
  writtenRecords,
} from "../../provider/contract/contract.ts";
import { sshRemote } from "../serve/serve.ts";
import {
  buildOf,
  buildUrl,
  digest as sha256,
  hash,
  release,
} from "../serve/state.ts";
import {
  type Context,
  diagnostic,
  type Provider,
  provider,
  say,
} from "./provider.ts";
import type { Controller } from "./setup.ts";
import {
  checksum,
  operationWaits,
  readinessWaits,
  Refusal,
  requireApply,
  runs,
  save,
  setBuild,
  type State,
  type WorkerCheck,
  type WorkerMachine,
} from "./state.ts";
import { serveIdentity, workerIdentity } from "./validation.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const dimensions = ["cpus", "memoryMb", "diskGb"] as const;
const OPERATION_POLLS = 8;
/** The port the member serve listens on, for local commands and workers. */
export const MEMBER_PORT = 9443;

/** The pool and replica of one worker, from the plan. */
export function replica(c: Controller, w: { pool: string; ordinal: number }) {
  const pool = c.plan.workerPools.find((p) => p.name === w.pool);
  const machine = pool?.machines.find((m) => m.ordinal === w.ordinal);
  requireApply(pool && machine, "worker not in the plan");
  return { pool, machine };
}

/** Every replica of the plan, in order: the apply workflow's slots. */
export function replicas(c: Controller) {
  return c.plan.workerPools.flatMap((pool) =>
    pool.machines.map((m) => ({
      name: m.worker,
      pool: pool.name,
      ordinal: m.ordinal,
      vmName: m.vmName,
      identity: workerIdentity(c.plan, pool.name, m.ordinal),
    }))
  );
}

/** The journal's workers that the plan no longer has: `cluster-scale`'s. */
export function leavers(c: Controller, s: State) {
  const planned = new Set(replicas(c).map((w) => w.name));
  return Object.entries(s.workers ?? {}).filter(([n]) => !planned.has(n))
    .map(([name, saved]) => ({ name, saved }));
}

/** The paths the cluster needs: one for every worker it has or wants. */
export function pathsOf(c: Controller, s: State, without?: string) {
  return [
    ...replicas(c).map((w) => w.identity),
    ...leavers(c, s).filter((w) => w.name !== without).map(({ saved }) =>
      workerIdentity(c.plan, saved.pool, saved.ordinal)
    ),
  ].map((from) => ({ from, to: serveIdentity(c.plan), port: MEMBER_PORT }));
}

/**
 * Have the provider let the workers reach the member's serve: one path for
 * every replica of the plan and every worker the journal still has, and no
 * other. A worker that leaves the plan keeps its path until a scale has
 * drained it and deleted its machine (`without`). It comes before the
 * workers' machines are made. `none` takes them away, for a destroy. A cluster
 * that never had workers asks nothing.
 */
export async function declarePaths(
  c: Controller,
  s: State,
  context: Context,
  { none = false, without }: { none?: boolean; without?: string } = {},
) {
  const { environment, cluster } = c.plan;
  const paths = none ? [] : pathsOf(c, s, without);
  if (!paths.length && !s.networkPaths) return;
  if (!s.networkPaths) {
    s.networkPaths = true;
    await save(c.root, s);
  }
  const set = await provider(context, c.target.behavior).setNetworkPaths({
    cluster: { environment, cluster },
    ...c.target.network === undefined ? {} : { network: c.target.network },
    paths,
  });
  requireApply(
    same(set.paths, paths) &&
      same(set.cluster, { environment, cluster }),
    "provider broke the contract: setNetworkPaths",
  );
  if (!paths.length) {
    delete s.networkPaths;
    await save(c.root, s);
  }
}

/** The binding of a worker's machine: what serve's binding is, but the plan. */
export async function workerBinding(c: Controller, vmName: string, m: Machine) {
  requireApply(m.name === vmName && m.providerId, "unverified machine");
  const providerBinding = await checksum([
    c.target.behavior,
    m.name,
    m.providerId,
  ]);
  return {
    providerBinding,
    machineId: uuid(await checksum(["machine", providerBinding])),
  };
}
export function uuid(hex: string) {
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "89ab"[parseInt(hex[16], 16) & 3] + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

/** Whether the provider's machine is the one the journal binds. */
export async function isBound(
  c: Controller,
  saved: WorkerMachine,
  m: Machine,
  vmName: string,
) {
  return !!saved.binding && !!m.providerId &&
    m.providerId === saved.providerId &&
    same(await workerBinding(c, vmName, m), saved.binding);
}

/**
 * Wait a little for a create the journal holds, and bind what it made: a
 * create that failed may have made a machine all the same.
 */
export async function finishCreate(
  c: Controller,
  p: Provider,
  identity: MachineIdentity,
  operation: OperationHandle,
  bind: (m: Machine) => Promise<void>,
): Promise<"bound" | "pending" | "failed"> {
  let failed = false;
  for (const wait of operationWaits(c.live).slice(0, 4)) {
    await sleep(wait);
    const step = await p.inspectOperation(operation);
    failed = step.status === "failed";
    if (step.status !== "pending") break;
  }
  const m = await p.inspectMachine(identity);
  if (!m.providerId) return failed ? "failed" : "pending";
  await bind(m);
  return "bound";
}
/** Bind a worker's machine in the journal. */
export async function bindWorker(
  c: Controller,
  s: State,
  saved: WorkerMachine,
  m: Machine,
) {
  saved.binding = await workerBinding(c, m.name, m);
  saved.providerId = m.providerId!;
  await save(c.root, s);
}

/** Whether a machine is known to be smaller than a size. */
export const tooSmall = ({ resources }: Machine, size: MachineResources) =>
  !!resources && dimensions.some((d) => resources[d] < size[d]);

const sorted = (labels: Record<string, string>) =>
  Object.entries(labels).toSorted(([a], [b]) => a < b ? -1 : 1);
/**
 * What of a worker's size and labels is no longer what the plan wants, by the
 * journal's record of what it was made with. Null when nothing is, or when a
 * journal from before that record cannot say.
 */
export function reshaped(
  saved: WorkerMachine | undefined,
  size: MachineResources,
  labels: Record<string, string>,
) {
  if (!saved?.binding) return null;
  const what = [
    ...saved.size && dimensions.some((d) => saved.size![d] !== size[d])
      ? ["size"]
      : [],
    ...saved.labels && !same(sorted(saved.labels), sorted(labels))
      ? ["labels"]
      : [],
  ];
  return what.length ? what.join(" and ") : null;
}

/** What the provider says of one worker's machine, held to the journal. */
export async function observeWorker(
  c: Controller,
  saved: WorkerMachine | undefined,
  m: Machine,
  vmName: string,
) {
  requireApply(m.name === vmName, "unverified machine");
  if (!m.providerId) requireApply(m.state !== "failed", "machine failed");
  // A bound machine that is gone (or another in its place) is for an
  // operator, as the serve's is: nothing makes it again.
  if (saved?.binding) {
    requireApply(m.state !== "absent", "machine binding changed: it is gone");
    requireApply(
      await isBound(c, saved, m, vmName),
      "machine binding changed",
    );
  }
  if (saved?.operation && m.operation?.kind === "ensure") {
    requireApply(
      same(m.operation, saved.operation),
      "provider operation changed",
    );
  }
  if (saved?.target && m.ssh) {
    requireApply(same(m.ssh, saved.target), "SSH target changed");
  }
  return m.state === "absent"
    ? "create"
    : m.operation?.kind === "ensure"
    ? "resume"
    : "reuse";
}

/** The machine request of one replica: the pool's size, the serve's image and network. */
export function workerRequest(
  c: Controller,
  serveRequest: { image: string; network?: string },
  identity: MachineIdentity,
) {
  const { pool } = replica(c, identity);
  return {
    machine: identity,
    size: { cpus: pool.cpus, memoryMb: pool.memoryMb, diskGb: pool.diskGb },
    image: serveRequest.image,
    ...serveRequest.network === undefined
      ? {}
      : { network: serveRequest.network },
  };
}

/** The journal's entry of one worker, made when there is none. */
function entryOf(
  c: Controller,
  s: State,
  w: { name: string; pool: string; ordinal: number },
  request: ReturnType<typeof workerRequest>,
) {
  const workers = s.workers ??= {};
  const saved = workers[w.name] ??= {
    pool: w.pool,
    ordinal: w.ordinal,
    binding: null,
    providerId: null,
    operation: null,
    target: null,
  };
  requireApply(
    saved.pool === w.pool && saved.ordinal === w.ordinal,
    "worker binding changed",
  );
  if (!saved.binding) {
    // Nothing is made yet, or not known to be: it is made as asked now.
    saved.size = request.size;
    saved.labels = replica(c, w).pool.labels;
    setBuild(saved, runs(s));
  }
  return saved;
}

/**
 * Ask for the machines of an apply's new workers, and wait for none: they boot
 * while the serve is set up, and each worker's own step finds its machine and
 * goes on. The journal has each before the provider is asked, and its operation
 * after, so a destroy finds them. What goes wrong here is left to that step,
 * which asks again and says it. True when the paths are declared.
 */
export async function startWorkers(
  c: Controller,
  s: State,
  workers: readonly WorkerCheck[],
  serveRequest: { image: string; network?: string },
  context: Context,
): Promise<boolean> {
  const fresh = workers.filter((w) => w.action === "create");
  if (!fresh.length) return false;
  say(context, "Opening the network between the workers and the serve");
  await declarePaths(c, s, context);
  const p = provider(context, c.target.behavior);
  for (const w of fresh) {
    say(context, "Asking the provider for the worker machine {name}", {
      name: w.vmName,
    });
    const request = workerRequest(
      c,
      serveRequest,
      workerIdentity(c.plan, w.pool, w.ordinal),
    );
    const saved = entryOf(c, s, w, request);
    await save(c.root, s);
    try {
      const { operation } = await p.ensureMachine(request);
      if (operation?.kind !== "ensure") continue;
      saved.operation = operation;
      await save(c.root, s);
    } catch {
      return true;
    }
  }
  return true;
}

/**
 * Make or find one replica's machine and wait until it can be reached over
 * SSH, as `ensure` does for the serve. The operation handle is in the
 * journal before its first poll; the binding and the target once known.
 * Returns the target, or null when the machine is still on its way.
 */
async function reach(
  c: Controller,
  s: State,
  w: WorkerCheck,
  request: ReturnType<typeof workerRequest>,
  context: Context,
): Promise<SshTarget | null> {
  const p = provider(context, c.target.behavior);
  const saved = entryOf(c, s, w, request);
  // What the journal holds, checked before anything is asked to change.
  await observeWorker(
    c,
    saved,
    await p.inspectMachine(request.machine),
    w.vmName,
  );
  const name = w.vmName;
  let machine = await p.ensureMachine(request);
  if (machine.operation && machine.operation.kind !== "ensure") {
    w.reason = "machine " + machine.operation.kind + " pending";
    return null;
  }
  if (machine.operation) {
    requireApply(
      !saved.operation || same(machine.operation, saved.operation),
      "provider operation changed",
    );
    saved.operation = machine.operation;
    await save(c.root, s);
    say(context, "Waiting for the provider to make {name}", { name });
    let done = false;
    for (let poll = 0; poll < OPERATION_POLLS && !done; poll++) {
      if (poll) await sleep(250);
      const step = await p.inspectOperation(machine.operation);
      requireApply(
        step.status !== "failed",
        "provider operation failed: " + (step.diagnostic ?? "no diagnostic"),
      );
      done = step.status === "succeeded";
    }
    if (!done) {
      w.reason = "machine creation pending";
      return null;
    }
    machine = await p.inspectMachine(request.machine);
  }
  const remote = sshRemote(context);
  say(context, "Waiting for {name} to start and answer over SSH", { name });
  for (const [attempt, wait] of readinessWaits(c.live).entries()) {
    if (attempt) {
      await sleep(wait);
      machine = await p.inspectMachine(request.machine);
    }
    await observeWorker(c, saved, machine, w.vmName);
    if (!machine.providerId) continue;
    const bound = await workerBinding(c, w.vmName, machine);
    if (!saved.binding) {
      saved.binding = bound;
      saved.providerId = machine.providerId;
      await save(c.root, s);
    }
    w.providerId = machine.providerId;
    const { ssh, resources } = machine;
    if (machine.state !== "running" || !ssh) continue;
    requireApply(
      resources && dimensions.every((d) => resources[d] >= request.size[d]),
      "machine below the requested size",
    );
    const ready = await remote.verify(ssh).then(
      () => remote.exec(ssh, ["true"], 10000),
    ).then(() => true, () => false);
    if (!ready) continue;
    saved.target = ssh;
    await save(c.root, s);
    return ssh;
  }
  w.reason = "SSH readiness pending";
  return null;
}

// What the cluster reads of a worker record. Nothing in it is secret.
const workerRecord = z.object({
  worker: z.string(),
  host: z.string(),
  phase: z.string(),
  ok: z.boolean(),
  reason: z.string().optional(),
  machineId: z.string().nullable(),
  summary: z.record(
    z.string(),
    z.union([z.string(), z.boolean(), z.number(), z.null()]),
  ),
});
export type WorkerRecord = z.infer<typeof workerRecord>;

/** Where both CAs are while the workers trust the old and the new one. */
export const trustKey = (c: Controller) => ({
  vault: c.federation?.vault ?? c.sources.key.vault,
  key: "trust-" + c.member,
});
export async function putTrust(c: Controller, context: Context, pem: string) {
  const { vault, key } = trustKey(c);
  const v = context.vaultService;
  requireApply(v?.put, "the Hub's vault cannot be written here");
  await v.put(vault, key, pem);
  requireApply(
    (await v.get(vault, key).catch(() => "")).trim() === pem.trim(),
    "the CAs were not stored in the Hub's vault",
  );
}
/** They are public: a vault that does not delete them keeps no secret. */
export async function dropTrust(c: Controller, context: Context) {
  const { vault, key } = trustKey(c);
  await context.vaultService?.delete?.(vault, key).catch(() => {});
}

/** The worker's settings: the global arguments of one call. Never a secret. */
export function workerSettings(
  c: Controller,
  s: State,
  w: { name: string; pool: string; ordinal: number },
  target: SshTarget,
  /** The plan's, unless the worker leaves it: then what it was made with. */
  labels: Record<string, string> = replica(c, w).pool.labels,
) {
  requireApply(c.workers && s.target && s.listen, "member not ready");
  const build = runs(s.workers?.[w.name]);
  return {
    target,
    name: w.name,
    labels,
    url: "wss://" + s.listen + ":" + MEMBER_PORT,
    // The member serve's CA: the cluster's own `ca` source. Not a secret. While
    // the serve changes to another one, and after it went back to the old one,
    // the workers trust both.
    ca: s.trust && s.rotating?.serve !== "checked" ? trustKey(c) : c.sources.ca,
    layout: c.workers.layout ?? { sudo: c.layout.sudo === true },
    member: {
      target: sshTarget.parse(s.target),
      sudo: c.layout.sudo === true,
      account: c.layout.owner,
      root: c.layout.root,
    },
    // The worker package's own default is the first build.
    ...build === release.version
      ? {}
      : { release: { ...buildOf(build), url: buildUrl(build) } },
    ...c.workers.tokenDuration === undefined
      ? {}
      : { tokenDuration: c.workers.tokenDuration },
  };
}

/**
 * The settings to take one of the journal's workers out, in the plan or not.
 * Null when it never got as far as a token, or the member cannot be asked.
 */
export function leaverSettings(c: Controller, s: State, worker: string) {
  const saved = s.workers?.[worker];
  if (!saved?.target || !s.target || !s.listen || !c.workers) return null;
  return workerSettings(
    c,
    s,
    { name: worker, pool: saved.pool, ordinal: saved.ordinal },
    sshTarget.parse(saved.target),
    saved.labels ?? { pool: saved.pool },
  );
}

/** One method of the worker behavior, for one worker; its record, checked. */
export async function runWorker(
  c: Controller,
  context: Context,
  method:
    | "install"
    | "deliverToken"
    | "connect"
    | "health"
    | "drain"
    | "rotate"
    | "remove"
    | "revoke",
  settings: ReturnType<typeof workerSettings>,
): Promise<WorkerRecord> {
  requireApply(
    context.runModel && c.workers,
    "worker calls need the orchestrator: run this step without a placement",
  );
  const behavior = c.workers.behavior;
  const result = await callShared(context.runModel, {
    definition: behavior,
    method,
    arguments: settings as unknown as Record<string, unknown>,
  });
  if (!result.ok) {
    throw new Refusal(
      "worker " + settings.name + " " + method + ": " +
        diagnostic(result.error.message),
    );
  }
  const written = await writtenRecords(
    context,
    behavior,
    "worker",
    result.resources,
  );
  const parsed = workerRecord.safeParse(written[0]?.attributes);
  requireApply(
    written.length === 1 && parsed.success &&
      // Worker names repeat across the clusters of one worker behavior; the
      // machine is this cluster's own.
      parsed.data.worker === settings.name &&
      parsed.data.host === settings.target.host,
    "worker broke the contract: " + method,
  );
  requireApply(
    parsed.data.ok,
    "worker " + settings.name + " " + method + ": " +
      diagnostic(parsed.data.reason ?? "not ok"),
  );
  return parsed.data;
}

const text = (v: unknown) =>
  typeof v === "string" ? v.slice(0, 32) : v === undefined ? null : String(v);

/**
 * One replica, start to end: its machine, then install, deliverToken,
 * connect and health. `w` records what each said; the journal keeps the
 * machine. Returns false when it is still on its way (`w.reason` says why).
 */
export async function applyWorker(
  c: Controller,
  s: State,
  w: WorkerCheck,
  serveRequest: { image: string; network?: string },
  context: Context,
): Promise<boolean> {
  const request = workerRequest(
    c,
    serveRequest,
    workerIdentity(
      c.plan,
      w.pool,
      w.ordinal,
    ),
  );
  const target = await reach(c, s, w, request, context);
  if (!target) return false;
  const settings = workerSettings(c, s, w, target);
  const { name } = w;
  say(context, "Installing swamp on {name}", { name });
  const installed = await runWorker(c, context, "install", settings);
  w.binary = text(installed.summary.binary);
  w.unit = text(installed.summary.unit);
  say(context, "Giving {name} its tokens", { name });
  const token = await runWorker(c, context, "deliverToken", settings);
  w.token = text(token.summary.token);
  w.serverToken = text(token.summary.serverToken);
  // A journal from before these: the worker package just held the token to
  // the labels, and the machine is no smaller than the size.
  const saved = s.workers![w.name];
  if (!saved.size || !saved.labels) {
    saved.size ??= request.size;
    saved.labels ??= settings.labels;
    await save(c.root, s);
  }
  say(context, "Connecting {name} to the serve", { name });
  const connected = await runWorker(c, context, "connect", settings);
  w.start = text(connected.summary.start);
  say(context, "Checking that {name} is healthy", { name });
  const health = await runWorker(c, context, "health", settings);
  requireApply(
    health.summary.healthy === true,
    "worker " + w.name + " unhealthy",
  );
  w.machineId = health.machineId?.slice(0, 64) ?? null;
  return true;
}

const measured =
  /^([0-9a-f]{32})\n([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\n?$/;
/**
 * One machine's identity, read over SSH with `cat`: SHA-256 of
 * "<machine-id>\n<boot_id>", as `serve-measure` computes it where a step
 * runs. It goes through the worker's fleet, not through swamp's dispatch.
 */
export async function measureMachine(context: Context, target: SshTarget) {
  const out = await sshRemote(context).exec(
    target,
    ["cat", "/etc/machine-id", "/proc/sys/kernel/random/boot_id"],
    15000,
  );
  const m = measured.exec(out);
  requireApply(m && !/^0+$/.test(m[1]), "worker measurement failed");
  return hash.parse(
    await sha256(new TextEncoder().encode(m[1] + "\n" + m[2])),
  );
}

/**
 * Where a placed step ran: the one worker of `pool` whose measurement is
 * the step's. A worker of another pool, or no worker at all, is a
 * placement mismatch; two workers with one measurement are refused too.
 */
export function placedOn(
  workers: { name: string; pool: string; digest: string | null }[],
  pool: string,
  stepDigest: string,
) {
  const matches = workers.filter((w) => w.digest === stepDigest);
  requireApply(
    matches.every((w) => w.pool === pool),
    "placement mismatch: the step ran on a worker of another pool",
  );
  requireApply(
    matches.length > 0,
    "placement mismatch: the step ran on no worker of its pool",
  );
  requireApply(matches.length === 1, "placement ambiguous: shared identity");
  return matches[0].name;
}
