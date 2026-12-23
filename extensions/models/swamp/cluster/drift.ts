/**
 * The drift report: what differs between a cluster and its plan, why, whether
 * it may pass by itself, and what a repair would do about it. It reads: the
 * only things it writes are its record and `drift.json`, its own draft.
 *
 * - A report is several method executions, since one worker takes about a
 *   tenth of swamp's 100 `runModel` calls: `lookPart` 0 is the serve, the
 *   Hub, the network paths, the workers that left the plan and the serve's
 *   certificates; 1 to 8 are one worker each; `report` puts them together.
 * - A provider that does not answer is told from one that refuses a machine
 *   by asking it something else (`capabilities`).
 * - A stale check-in at the Hub is a finding of its own that a repair does
 *   nothing about: no machine is ever replaced for it.
 * - The fingerprint covers what a repair would act on, or be stopped by. What
 *   may pass by itself, and a credential that ends soon, are not in it.
 */
import {
  type Machine,
  type MachineIdentity,
  sshTarget,
} from "../../provider/contract/contract.ts";
import {
  certificateDates,
  lookAtMember,
  sshRemote,
  Unavailable,
  vaultSecrets,
} from "../serve/serve.ts";
import { bytes } from "../serve/state.ts";
import { bindingOf, hubAccess, reason, runtime } from "./controller.ts";
import {
  type Credential,
  draft,
  type Drift,
  driftRecord,
  type DriftStep,
  type Finding,
  type Part,
  part,
  repairs,
} from "./finding.ts";
import { checkIn } from "./hub.ts";
import { type Context, provider } from "./provider.ts";
import { type Controller, current, simulatedAt } from "./setup.ts";
import {
  checksum,
  empty,
  locked,
  read,
  Refusal,
  requireApply,
  type State,
  write,
} from "./state.ts";
import { serveIdentity } from "./validation.ts";
import {
  isBound,
  leavers,
  pathsOf,
  replica,
  replicas,
  reshaped,
  runWorker,
  tooSmall,
  workerSettings,
} from "./workers.ts";

/** A credential that ends within this many days is reported. */
export const EXPIRES_WITHIN_DAYS = 14;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
/** The waits before the second and the third try of what may pass. */
export const backoff = (live: boolean) => live ? [5000, 20000] : [100, 300];

type Subject = Finding["subject"];
type Say = [
  cause: Finding["cause"],
  lasting: Finding["lasting"],
  action: Finding["action"],
  reason: string,
];
const say = (
  subject: Subject,
  providerId: string | null | undefined,
  [cause, lasting, action, why]: Say,
): Finding => ({
  subject,
  cause,
  lasting,
  action,
  reason: why.slice(0, 160),
  providerId: providerId ?? null,
});

/** A provider's refusal: of this machine, or of everything. */
export async function providerDown(c: Controller, context: Context) {
  return await provider(context, c.target.behavior).capabilities().then(
    () => false,
    () => true,
  );
}

/** One machine as the provider has it, or why it does not say. */
async function machineOf(
  c: Controller,
  context: Context,
  identity: MachineIdentity,
): Promise<{ machine: Machine } | { said: Say }> {
  const p = provider(context, c.target.behavior);
  try {
    return { machine: await p.inspectMachine(identity) };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const why = error.message;
    return {
      said: await providerDown(c, context)
        ? ["provider-unreachable", "transient", "wait", why]
        : ["machine-refused", "permanent", "person", why],
    };
  }
}

/**
 * What is wrong with a bound machine, whichever it is. `gone` is what is said
 * of one the provider has no more: the serve's and a worker's differ.
 */
function machineSays(
  m: Machine,
  bound: boolean,
  target: unknown,
  gone: Say,
): Say | null {
  if (m.state === "absent") return gone;
  if (!m.providerId) {
    return [
      "machine-unreachable",
      "transient",
      "wait",
      "its provider cannot reach the machine: it may be off, or lost",
    ];
  }
  if (!bound) {
    return [
      "machine-foreign",
      "permanent",
      "person",
      "an unknown machine is in its place: " + m.providerId.slice(0, 60),
    ];
  }
  if (m.operation || m.state === "pending") {
    return [
      "machine-busy",
      "transient",
      "wait",
      "its provider is at work on the machine",
    ];
  }
  if (m.state === "stopped") {
    return [
      "machine-stopped",
      "permanent",
      "person",
      "the machine is stopped: start it at its provider",
    ];
  }
  if (m.state === "failed") {
    return [
      "machine-failed",
      "permanent",
      "person",
      "its provider calls the machine failed",
    ];
  }
  if (target && m.ssh && !same(m.ssh, target)) {
    return [
      "ssh-target-changed",
      "permanent",
      "person",
      "the machine's address, user or host key is not the one it was made with",
    ];
  }
  return null;
}

/** The serve and its machine. */
async function lookAtServe(
  c: Controller,
  s: State,
  context: Context,
  own: (actual: State) => boolean,
): Promise<Part> {
  const subject: Subject = { kind: "serve", name: "serve" };
  const out: Part = {
    looked: [],
    findings: [],
    credentials: [],
    serveReady: false,
  };
  const found = await machineOf(c, context, serveIdentity(c.plan));
  const m = "machine" in found ? found.machine : null;
  const row: Part["looked"][number] = {
    role: "serve",
    name: "serve",
    vmName: c.plan.vmName,
    machine: m?.state ?? null,
    providerId: m?.providerId ?? null,
    healthy: null,
  };
  out.looked.push(row);
  const add = (what: Say) =>
    out.findings.push(say(subject, m?.providerId ?? s.providerId, what));
  if (!s.binding || !s.memberId || s.initialization !== "ready" || !s.target) {
    add([
      "not-applied",
      "permanent",
      "apply",
      "the serve was never brought up whole: run cluster-apply",
    ]);
    return out;
  }
  if ("said" in found) {
    add(found.said);
    return out;
  }
  const bound = !!m!.providerId && m!.providerId === s.providerId &&
    m!.name === c.plan.vmName &&
    same(await bindingOf(c, m!).catch(() => null), s.binding);
  const machine = machineSays(m!, bound, s.target, [
    "machine-gone",
    "permanent",
    "restore",
    "the serve's machine is gone: restore a backup onto a new one " +
    "(cluster-restore)",
  ]);
  if (machine) {
    add(machine);
    return out;
  }
  const r = await runtime(c, s, empty(crypto.randomUUID()), context, own);
  const request = { ...s.binding, target: r.config.target };
  let look = await lookAtMember(request, r);
  // One that is just starting answers a moment later.
  if (look.serve === "failed" || look.reach === "no-ssh") {
    await sleep(backoff(c.live)[0]);
    look = await lookAtMember(request, r);
  }
  row.healthy = look.serve === "ready" && !look.broken.length &&
    !look.exposed.length && !look.shadow &&
    !look.lost.length;
  if (look.reach === "answers") row.userContent = look.userContent;
  if (look.reach === "no-ssh") {
    row.healthy = null;
    add([
      "ssh-unreachable",
      "transient",
      "wait",
      "the machine runs and takes no SSH login",
    ]);
  } else if (look.reach === "foreign") {
    add([
      "foreign-installation",
      "permanent",
      "person",
      "the machine carries a serve installation that is not this cluster's",
    ]);
  } else if (look.lost.length) {
    add([
      "state-lost",
      "permanent",
      "restore",
      "the serve lost its " + look.lost.join(" and ") +
      ": restore a backup (cluster-restore)",
    ]);
  } else if (look.exposed.length) {
    add([
      "files-exposed",
      "permanent",
      "person",
      "not the service account's alone any more: " +
      look.exposed.join(", ") + ": find out who changed that, then remove it",
    ]);
  } else if (look.shadow) {
    add([
      "files-shadowed",
      "permanent",
      "person",
      "in place of the serve's own smoke, rename or remove: " +
      look.shadow,
    ]);
  } else if (look.broken.length) {
    add([
      "files-changed",
      "permanent",
      "reinstall",
      "missing or changed: " + look.broken.join(", "),
    ]);
  } else if (!look.running) {
    add(["stopped", "permanent", "restart", "the serve does not run"]);
  } else if (look.serve === "failed") {
    add([
      "not-answering",
      "permanent",
      "reinstall",
      "the serve runs and does not answer as it should",
    ]);
  }
  if (look.staged) {
    add([
      "plan-staged",
      "permanent",
      "apply",
      "how the serve runs is not what the plan says now: run cluster-apply",
    ]);
  }
  // The ones the member's own commands and its workers' setup use.
  for (const [kind, expiresAt] of Object.entries(look.tokens)) {
    if (kind === "admin" && !s.listen) continue;
    out.credentials.push({
      of: "serve",
      kind: kind === "admin" ? "admin-token" : "probe-token",
      expiresAt,
    });
  }
  out.serveReady = look.serve === "ready" || look.serve === "joining";
  await lookAtHub(c, s, context, out, look.instanceId);
  return out;
}

/** The member as the Hub has it. */
async function lookAtHub(
  c: Controller,
  s: State,
  context: Context,
  out: Part,
  instance: string | null,
) {
  const add = (...what: Say) =>
    out.findings.push(
      say({ kind: "hub", name: "check-in" }, s.providerId, what),
    );
  let seen: Awaited<ReturnType<typeof checkIn>>;
  try {
    seen = await patiently(
      c.live,
      () => checkIn(c, hubAccess(c, context), instance),
    );
  } catch (error) {
    if (error instanceof Unavailable) {
      add(
        "hub-unreachable",
        "transient",
        "wait",
        "the Hub does not answer: its view of the serve is not known",
      );
    } else {
      add(
        "hub-refused",
        "permanent",
        "person",
        "the Hub's answer about this member cannot be read",
      );
    }
    return;
  }
  for (const expiresAt of seen.unused) {
    out.credentials.push({ of: "serve", kind: "join-token", expiresAt });
  }
  if (seen.skewed) {
    add(
      "clock-skew",
      "permanent",
      "person",
      "the Hub's clock and this one are more than 5 seconds apart",
    );
  } else if (!seen.memberId) {
    add(
      "member-removed",
      "permanent",
      "person",
      "the Hub has this member no more: it cannot check in again",
    );
  } else if (seen.memberId !== s.memberId) {
    add(
      "member-changed",
      "permanent",
      "person",
      "the Hub has another member under this name",
    );
  } else if (!seen.fresh) {
    add(
      "check-in-stale",
      "transient",
      "wait",
      out.serveReady
        ? "the serve runs and the Hub has not seen it lately: it checks in " +
          "by itself; nothing is replaced for it"
        : "the Hub has not seen the serve lately, as its own finding explains",
    );
  }
}

/** The rest of the first part: paths, workers that left, certificates. */
async function lookAround(
  c: Controller,
  s: State,
  context: Context,
  out: Part,
) {
  const down = out.findings.some((f) => f.cause === "provider-unreachable");
  if (s.networkPaths && !down) {
    const add = (...what: Say) =>
      out.findings.push(say({ kind: "network", name: "paths" }, null, what));
    const { environment, cluster } = c.plan;
    try {
      const { status } = await provider(context, c.target.behavior)
        .inspectNetworkPaths({
          cluster: { environment, cluster },
          ...c.target.network === undefined
            ? {}
            : { network: c.target.network },
          paths: pathsOf(c, s),
        });
      if (status === "differs") {
        add(
          "paths-differ",
          "permanent",
          "paths",
          "the network does not have exactly the cluster's paths",
        );
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      add("paths-unreadable", "transient", "wait", error.message);
    }
  }
  for (const { name, saved } of leavers(c, s)) {
    out.findings.push(say({ kind: "worker", name }, saved.providerId, [
      "extra",
      "permanent",
      "scale",
      "the plan has this worker no more: cluster-scale takes it out",
    ]));
  }
  // The vault's copies: what a reinstall or a new unit delivers.
  const ends = await certificateDates(vaultSecrets(context, c.sources).secret);
  out.credentials.push(
    { of: "serve", kind: "tls-certificate", expiresAt: ends.cert },
    { of: "serve", kind: "tls-ca", expiresAt: ends.ca },
  );
}

/** An expiry as a worker's record has it, in the one form a report uses. */
const date = (v: unknown) => {
  const at = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
};

/** What a worker's `health` says is wrong, the worst first. */
export function workerSays(
  h: Record<string, string | boolean | number | null>,
): Say | null {
  const state = String(h.tokenState);
  if (["expired", "revoked", "absent"].includes(state)) {
    return [
      "token-ended",
      "permanent",
      "enroll",
      "its enrollment token is " + state,
    ];
  }
  if (h.serverTokens === 0) {
    return [
      "token-ended",
      "permanent",
      "enroll",
      "it has no server token that still works",
    ];
  }
  if (state === "enrolled" && h.bound === false) {
    return [
      "token-not-bound",
      "permanent",
      "enroll",
      "its token is bound to another machine id",
    ];
  }
  const listed = h.status === "idle" || h.status === "busy";
  if (listed && h.labels === false) {
    return [
      "labels-differ",
      "permanent",
      "enroll",
      "the serve has it with other labels than its token's",
    ];
  }
  // A worker package from before these does not say.
  if (h.installed === false || h.tokenFiles === false) {
    return [
      "files-changed",
      "permanent",
      "reinstall",
      h.installed === false
        ? "its binary, CA, unit or directories are missing or changed"
        : "its token files are missing",
    ];
  }
  if (h.active !== undefined && h.active !== "active") {
    return ["stopped", "permanent", "restart", "the worker does not run"];
  }
  if (!listed) {
    return [
      "not-connected",
      "transient",
      "restart",
      "the worker runs and the serve does not list it connected",
    ];
  }
  return h.healthy === true
    ? null
    : ["unhealthy", "permanent", "restart", "the worker is not healthy"];
}

/** One worker of the plan and its machine. */
async function lookAtWorker(
  c: Controller,
  s: State,
  context: Context,
  w: ReturnType<typeof replicas>[number],
  serveReady: boolean,
): Promise<Part> {
  const saved = s.workers?.[w.name];
  const out: Part = { looked: [], findings: [], credentials: [] };
  const found = await machineOf(c, context, w.identity);
  const m = "machine" in found ? found.machine : null;
  const row: Part["looked"][number] = {
    role: "worker",
    name: w.name,
    vmName: w.vmName,
    machine: m?.state ?? null,
    providerId: m?.providerId ?? null,
    healthy: null,
  };
  out.looked.push(row);
  const add = (what: Say) => {
    out.findings.push(
      say(
        { kind: "worker", name: w.name },
        m?.providerId ?? saved?.providerId,
        what,
      ),
    );
    return out;
  };
  if ("said" in found) return add(found.said);
  const { cpus, memoryMb, diskGb, labels } = replica(c, w).pool;
  const size = { cpus, memoryMb, diskGb };
  // Taken out by a repair that has not made it again, or set it up, yet.
  const began = s.repairing?.scope === c.scope &&
    s.repairing.findings.some((f) =>
      f.action === "replace" && f.subject.name === w.name
    );
  if (saved?.retired || (began && !saved?.target)) {
    return add([
      "taken-out",
      "permanent",
      "replace",
      "it was taken out and not made again yet",
    ]);
  }
  if (!saved?.binding) {
    const making = saved?.operation?.kind === "ensure";
    return m!.state === "absent" || making
      ? add([
        "not-made",
        "permanent",
        "apply",
        making
          ? "its machine is still being made: run cluster-apply"
          : "the plan has it and it was never made: run cluster-apply",
      ])
      : add([
        "machine-foreign",
        "permanent",
        "person",
        "an unknown machine is in its place",
      ]);
  }
  const said = machineSays(
    m!,
    await isBound(c, saved, m!, w.vmName).catch(() => false),
    saved.target,
    [
      "machine-gone",
      "permanent",
      "replace",
      "its machine is gone",
    ],
  );
  if (said) return add(said);
  const what = reshaped(saved, size, labels) ??
    (tooSmall(m!, size) ? "size" : null);
  if (what) {
    return add([
      "reshaped",
      "permanent",
      "scale",
      "its " + what + " changed: run cluster-scale",
    ]);
  }
  if (!saved.target || !s.listen || !c.workers) {
    return add([
      "not-made",
      "permanent",
      "apply",
      "its machine was made and never set up: run cluster-apply",
    ]);
  }
  // Its tokens and its connection are the serve's to say. A repair of the
  // serve verifies every worker after it.
  if (!serveReady) return out;
  const target = sshTarget.parse(saved.target);
  let summary;
  try {
    summary = (await runWorker(
      c,
      context,
      "health",
      workerSettings(c, s, w, target),
    )).summary;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const remote = sshRemote(context);
    const up = await remote.verify(target)
      .then(() => remote.exec(target, ["true"], 15000))
      .then(() => true, () => false);
    return add(
      up ? ["health-unreadable", "transient", "wait", error.message] : [
        "ssh-unreachable",
        "transient",
        "wait",
        "the machine runs and takes no SSH login",
      ],
    );
  }
  row.healthy = summary.healthy === true;
  out.credentials.push(
    {
      of: w.name,
      kind: "enrollment-token",
      expiresAt: date(summary.tokenExpiresAt),
    },
    {
      of: w.name,
      kind: "server-token",
      expiresAt: date(summary.serverTokenExpiresAt),
    },
  );
  const wrong = workerSays(summary);
  if (wrong) {
    row.healthy = false;
    add(wrong);
  }
  return out;
}

/** Try what the Hub may answer a moment later, three times at most. */
export async function patiently<T>(
  live: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  for (const wait of backoff(live)) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
    }
    await sleep(wait);
  }
  return await fn();
}

const file = (root: string) => root + "/drift.json";
async function readDraft(root: string) {
  try {
    return draft.parse(await read(file(root)));
  } catch {
    // None, or one of another version: a report starts over.
    return null;
  }
}

/** Look at one part and add it to the run's draft. Under the caller's lock. */
export async function lookPart(
  c: Controller,
  s: State,
  context: Context,
  run: string,
  slot: number,
) {
  let found: Part;
  const kept = slot === 0 ? null : await readDraft(c.root);
  if (slot === 0) {
    const holder = s.owner;
    found = await lookAtServe(
      c,
      s,
      context,
      (actual) => same(actual.owner, holder) && actual.scope === c.scope,
    );
    await lookAround(c, s, context, found);
  } else {
    const w = replicas(c)[slot - 1];
    if (!w) return;
    requireApply(
      kept?.run === run && kept.scope === c.scope,
      "the report was not begun, or another began since",
    );
    found = await lookAtWorker(
      c,
      s,
      context,
      w,
      kept.parts["0"]?.serveReady === true,
    );
  }
  const next = draft.parse({
    run,
    scope: c.scope,
    startedAt: kept?.startedAt ?? new Date().toISOString(),
    parts: { ...kept?.parts, [slot]: part.parse(found) },
  });
  const tmp = c.root + "/" + crypto.randomUUID() + ".tmp";
  await write(tmp, bytes(JSON.stringify(next)));
  await Deno.rename(tmp, file(c.root));
}

export const repairable = (f: Finding) =>
  (repairs as readonly string[]).includes(f.action);

/**
 * Whether a repair can take these findings on. The serve comes first: what is
 * wrong with it, or with the Hub it has to check in at, stops the whole
 * repair. A worker nothing can be done for is left alone, and stops nothing.
 */
export function verdict(
  findings: Finding[],
): { repair: Drift["repair"]; repairReason: string } {
  const about = (f: Finding) =>
    (f.subject.kind === "worker" ? "worker " : "") + f.subject.name + ": " +
    f.reason;
  const work = findings.filter(repairable);
  const central = findings.filter((f) =>
    f.subject.kind === "serve" || f.subject.kind === "hub"
  );
  const mending = central.some(repairable);
  const stop = central.find((f) => !repairable(f) && f.action !== "wait") ??
    // The plan is another now: carry that out, or stage the old one again.
    findings.find((f) =>
      f.action === "apply" || f.action === "scale" && f.cause !== "extra"
    ) ??
    // What the serve would be given again has ended.
    (mending ? findings.find((f) => f.cause === "expired") : undefined);
  const answer = (repair: Drift["repair"], f?: Finding) => ({
    repair,
    repairReason: f ? about(f).slice(0, 160) : "",
  });
  if (stop) return answer("blocked", stop);
  const wait = central.find((f) =>
    f.action === "wait" &&
    // It follows from the serve, which is about to be put right.
    !(f.cause === "check-in-stale" && mending)
  );
  if (wait) return answer("wait", wait);
  if (work.length) return answer("available");
  const left = findings.find((f) => f.action !== "rotate");
  return left?.action === "wait"
    ? answer("wait", left)
    : answer("nothing", left);
}

/** What the credentials' dates say today. */
export function judge(
  credentials: Credential[],
  within: number,
  now: number,
): { credentials: Drift["credentials"]; findings: Finding[] } {
  const findings: Finding[] = [];
  const judged = credentials.map((k) => {
    const at = k.expiresAt === null ? NaN : Date.parse(k.expiresAt);
    const state = Number.isNaN(at)
      ? "unknown" as const
      : at <= now
      ? "expired" as const
      : at <= now + within * 86400000
      ? "soon" as const
      : "ok" as const;
    // An expired worker token is its worker's own finding, and an unused join
    // token lives for minutes.
    const worker = k.of !== "serve";
    if (
      k.kind !== "join-token" &&
      (state === "soon" || state === "expired" && !worker)
    ) {
      findings.push(
        say({ kind: "credential", name: k.of + " " + k.kind }, null, [
          state === "soon" ? "expires-soon" : "expired",
          "permanent",
          "rotate",
          (state === "soon" ? "ends " : "ended ") + k.expiresAt,
        ]),
      );
    }
    return { ...k, state };
  });
  return { credentials: judged, findings };
}

/** Put the run's parts together. Under the caller's lock. */
export async function assemble(
  c: Controller,
  s: State,
  run: string,
  within = EXPIRES_WITHIN_DAYS,
): Promise<Drift> {
  const kept = await readDraft(c.root);
  requireApply(
    kept?.run === run && kept.scope === c.scope,
    "the report was not begun, or another began since",
  );
  const parts = ["0", ...replicas(c).map((_, i) => String(i + 1))].map((n) => {
    requireApply(kept.parts[n], "the report is not complete");
    return kept.parts[n];
  });
  const { credentials, findings: ending } = judge(
    parts.flatMap((p) => p.credentials),
    within,
    Date.now(),
  );
  const findings = [...parts.flatMap((p) => p.findings), ...ending];
  const acts = findings.filter((f) =>
    f.action !== "wait" && f.action !== "rotate"
  ).map((
    f,
  ) => [f.subject.kind, f.subject.name, f.cause, f.action, f.providerId])
    .map((f) => JSON.stringify(f)).toSorted();
  return driftRecord.parse({
    simulated: !c.live,
    run,
    status: findings.length ? "drift" : "clean",
    reason: "",
    environment: c.plan.environment,
    cluster: c.plan.cluster,
    ...verdict(findings),
    machines: parts.flatMap((p) => p.looked),
    findings,
    credentials,
    fingerprint: await checksum([
      "drift",
      c.scope,
      s.memberId,
      s.binding,
      acts,
    ]),
    startedAt: kept.startedAt,
    finishedAt: new Date().toISOString(),
  });
}

/** A report needs a cluster nothing is at work on. */
async function idle<T>(
  root: string,
  fn: (c: Controller, s: State) => Promise<T>,
) {
  return await locked(root, async (s) => {
    // What an apply, a scale or a repair has half done is no drift.
    requireApply(!s.owner, "controller busy");
    // Nor is what an open restore has: that one is run again.
    requireApply(!s.restoring, "restore in progress");
    requireApply(!s.upgrading, "upgrade in progress");
    requireApply(!s.rotating, "rotation in progress");
    requireApply(
      !s.destroyed && !s.destroying,
      s.destroying ? "destroy in progress" : "cluster destroyed",
    );
    return await fn(await current(root, s.scope), s);
  });
}

/** One step of `cluster-inspect`. What stops it is in the report. */
export async function driftLook(
  root: string,
  { run, slot }: { run: string; slot: number },
  context: Context,
): Promise<DriftStep> {
  const step = { simulated: await simulatedAt(root), run, slot };
  try {
    const parts = await idle(root, async (c, s) => {
      await lookPart(c, s, context, run, slot);
      return replicas(c).length + 1;
    });
    return { ...step, parts, status: "ok", reason: "" };
  } catch (error) {
    return { ...step, parts: 0, status: "refused", reason: reason(error) };
  }
}

/** The end of `cluster-inspect`: the report, or why there is none. */
export async function driftReport(
  root: string,
  { run, expiresWithinDays }: { run: string; expiresWithinDays?: number },
): Promise<Drift> {
  try {
    return await idle(root, (c, s) => assemble(c, s, run, expiresWithinDays));
  } catch (error) {
    return {
      simulated: await simulatedAt(root),
      run,
      status: "refused",
      reason: reason(error),
      environment: null,
      cluster: null,
      repair: "nothing",
      repairReason: "",
      machines: [],
      findings: [],
      credentials: [],
      fingerprint: null,
      startedAt: null,
      finishedAt: new Date().toISOString(),
    };
  }
}
