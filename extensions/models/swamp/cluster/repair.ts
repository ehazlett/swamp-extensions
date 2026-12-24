/**
 * Repair: put a cluster right from a reviewed drift report. It is a scale
 * over the same plan, under the same claim, with steps of its own before it:
 * the workflow `cluster-repair` looks again (`review`, drift.ts), accepts the
 * report (`repair`), then `ensure` (which declares the network paths again),
 * `mend` (the serve), `bootstrap`, the `change` steps (one worker at a time)
 * and the apply's own verification.
 *
 * - It takes a report's fingerprint and refuses one that is not the report it
 *   makes again under the claim (`stale report`).
 * - It never touches the serve's machine, and does nothing about a stale
 *   check-in. Only a worker whose machine the provider says is gone, or that
 *   was taken out already, is made again, as a scale does it (scale.ts).
 * - What may pass is tried three times at most, with longer waits, and then
 *   leaves the repair `pending`. What does not pass stops it (`blocked`).
 * - A worker nothing can be done for is left as it is. The rest is repaired,
 *   and the repair ends not verified, with that worker's name.
 * - The same command goes on with a repair that stopped: the journal keeps
 *   the findings it accepted, and what is found then has to be of those.
 */
import { sshTarget } from "../../provider/contract/contract.ts";
import {
  MendError,
  mendMember,
  type Runtime,
  Unavailable,
  Waiting,
} from "../serve/serve.ts";
import { assemble, backoff, lookPart, repairable, verdict } from "./drift.ts";
import type { Finding, RepairProgress } from "./finding.ts";
import { type Context, provider } from "./provider.ts";
import { beginScale, poolsOf, wantedWorker } from "./scale.ts";
import type { Controller } from "./setup.ts";
import {
  type Observation,
  Refusal,
  requireApply,
  save,
  type ScaleChange,
  type State,
} from "./state.ts";
import { replica, replicas, runWorker, workerSettings } from "./workers.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** How often a repair tries one thing. */
export const TRIES = 3;
/** The `change` steps the workflow has. */
const CHANGES = 24;

/** What no other try changes. */
const PERMANENT =
  /refused|denied|permission|credential|not offered|binding changed|target changed|below the requested|labels-changed|unverified|broke the contract|collision|not the one|plan again|no operator|not ready/i;
export const permanent = (error: unknown) =>
  !(error instanceof Unavailable || error instanceof Waiting) &&
  !(error instanceof Refusal && !PERMANENT.test(error.message));

const rank = ["none", "paths", "restart", "reinstall", "enroll", "replace"];
const key = (f: Finding) => f.subject.kind + " " + f.subject.name;

/**
 * Whether what is found now is what an accepted repair left: nothing to
 * repair but what it accepted, no more of it than it accepted, on the same
 * machines. A worker's own state is not known while the serve is down, so
 * after a repair of the serve it may be found then: it is brought up as an
 * apply would.
 */
export function goesOn(accepted: Finding[], now: Finding[]) {
  const before = new Map(accepted.filter(repairable).map((f) => [key(f), f]));
  const serve = before.has("serve serve");
  return now.filter(repairable).every((f) => {
    const a = before.get(key(f));
    if (!a) {
      return serve && f.subject.kind === "worker" && f.action !== "replace";
    }
    return rank.indexOf(f.action) <= rank.indexOf(a.action) &&
      (a.action === "replace" || a.providerId === f.providerId);
  });
}

/** One part of the report again, under the claim. One workflow slot. */
export async function review(
  c: Controller,
  s: State,
  o: Observation,
  slot: number,
  context: Context,
) {
  if (slot === 0) {
    o.repair = {
      fingerprint: null,
      parts: replicas(c).length + 1,
      resumed: false,
      findings: [],
      serve: { action: "none", mended: false, tries: 0 },
      workers: [],
      left: [],
    };
  }
  await lookPart(c, s, context, o.applyRunId, slot);
}

/** Accept the report, or go on with the one accepted before. */
export async function acceptRepair(
  c: Controller,
  s: State,
  o: Observation,
  fingerprint: string | undefined,
  context: Context,
  /** The digest of the serve as `ensure` will find it. */
  serve: () => Promise<string>,
) {
  requireApply(fingerprint, "a repair needs its report's fingerprint");
  const report = await assemble(c, s, o.applyRunId);
  const { findings } = report;
  const answer = verdict(findings);
  if (answer.repair === "wait") {
    // Not the moment to say whether the report is stale.
    o.status = "pending";
    o.reason = answer.repairReason;
    return;
  }
  const last = s.repairing;
  const resumed = last?.fingerprint === fingerprint && last.scope === c.scope;
  requireApply(
    report.fingerprint === fingerprint ||
      resumed && goesOn(last.findings, findings),
    "stale report",
  );
  requireApply(answer.repair !== "blocked", answer.repairReason);
  requireApply(
    answer.repair === "available" || resumed,
    ("nothing to repair" +
      (answer.repairReason ? ": " + answer.repairReason : "")).slice(0, 160),
  );
  const digest = await serve();
  const accepted = resumed ? last.findings : findings;
  const known = new Set(accepted.filter(repairable).map(key));
  const of = (kind: string, name: string) =>
    findings.filter((f) => f.subject.kind === kind && f.subject.name === name);
  const p = provider(context, c.target.behavior);
  const changes: ScaleChange[] = [];
  const workers: RepairProgress["workers"] = [];
  const left: RepairProgress["left"] = [];
  for (const w of replicas(c)) {
    const [f] = of("worker", w.name);
    if (f && !repairable(f)) {
      left.push({ name: w.name, lasting: f.lasting, reason: f.reason });
      continue;
    }
    const action = f && known.has(key(f)) ? f.action : "none";
    if (action === "replace") {
      // As a scale sees it now: to be taken out, or made already in part.
      changes.push(await wantedWorker(c, s, p, w));
    } else {
      const { cpus, memoryMb, diskGb, labels } = replica(c, w).pool;
      const saved = s.workers![w.name];
      changes.push({
        name: w.name,
        pool: w.pool,
        ordinal: w.ordinal,
        vmName: w.vmName,
        action: "keep",
        machine: "running",
        providerId: saved.providerId,
        from: { size: saved.size ?? null, labels: saved.labels ?? null },
        to: { size: { cpus, memoryMb, diskGb }, labels },
        reason: f?.reason ?? "",
      });
    }
    workers.push({
      name: w.name,
      action: action as RepairProgress["workers"][number]["action"],
      ready: false,
      tries: 0,
    });
  }
  if (!resumed) s.repairing = { fingerprint, scope: c.scope, findings };
  // Open, until the cluster is verified again.
  else delete last.done;
  const mend = of("serve", "serve").find(repairable)?.action;
  beginScale(s, o, {
    fingerprint,
    resumed,
    serve: digest,
    changes,
    pools: poolsOf(c, s, changes),
    waiting: [],
  });
  // Every try is a step of its own.
  o.scale!.steps = changes.length
    ? Math.min(CHANGES, o.scale!.steps * TRIES)
    : 0;
  o.repair = {
    fingerprint,
    parts: replicas(c).length + 1,
    resumed,
    findings,
    serve: {
      action: mend === "restart" || mend === "reinstall" ? mend : "none",
      mended: false,
      tries: 0,
    },
    workers,
    left,
  };
}

/** After a try that failed: another one, or the end of the repair. */
function after(o: Observation, tries: number, final: boolean, why: string) {
  if (final) {
    o.status = "blocked";
    o.reason = why.slice(0, 160);
  } else if (tries >= TRIES) {
    o.status = "pending";
    o.reason = why.slice(0, 140) + ", " + tries + " tries";
  } else {
    o.status = "progress";
    o.reason = "";
  }
}

/** Stop the serve and put its files back: one try. One workflow slot. */
export async function mend(
  s: State,
  o: Observation,
  live: boolean,
  runtime: () => Promise<Runtime>,
) {
  const { serve } = o.repair!;
  if (serve.action === "none" || serve.mended) return;
  if (serve.tries) await sleep(backoff(live)[serve.tries - 1]);
  serve.tries++;
  const r = await runtime();
  try {
    await mendMember({ ...s.binding, target: r.config.target }, r, {
      reinstall: serve.action === "reinstall",
    });
    serve.mended = true;
  } catch (error) {
    if (!(error instanceof MendError)) throw error;
    after(o, serve.tries, error.permanent, "serve: " + error.message);
  }
}

/** The serve started and verified, waiting a little for what may pass. */
export async function patientBootstrap(
  o: Observation,
  live: boolean,
  enroll: () => Promise<void>,
  after = "after its repair",
) {
  for (const wait of [...backoff(live), null]) {
    await enroll();
    if (o.status !== "pending" || wait === null) break;
    o.status = "progress";
    o.reason = "";
    await sleep(wait);
  }
  if (o.status === "blocked" && !o.reason.startsWith("collision")) {
    o.reason = ("the serve does not verify " + after + " (" + o.reason +
      "): look at it on its machine").slice(0, 160);
  }
}

/**
 * One try at one worker: stopped (`drain`) or its tokens revoked (`remove`)
 * first, when that is its repair, then brought up as an apply does. `next`
 * is the scale's own step.
 */
export async function repairWorker(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
  name: string,
  next: () => Promise<void>,
) {
  const row = o.repair!.workers.find((w) => w.name === name)!;
  if (row.tries) await sleep(backoff(c.live)[row.tries - 1]);
  row.tries++;
  await save(c.root, s);
  try {
    const target = s.workers?.[name]?.target;
    if (!row.ready && row.action !== "none" && row.action !== "replace") {
      requireApply(target, "worker " + name + " not ready");
      const w = replicas(c).find((w) => w.name === name)!;
      await runWorker(
        c,
        context,
        row.action === "enroll" ? "remove" : "drain",
        workerSettings(c, s, w, sshTarget.parse(target)),
      );
      row.ready = true;
      await save(c.root, s);
    }
    await next();
  } catch (error) {
    const why = error instanceof Refusal ? error.message : null;
    if (why === null && permanent(error)) throw error;
    after(
      o,
      row.tries,
      permanent(error),
      why ?? "worker " + name + ": Hub unavailable",
    );
    return;
  }
  // The scale leaves what is still under way `pending`: here it is a try.
  if (o.status === "pending") {
    after(o, row.tries, false, o.reason);
  } else row.tries = 0;
}

/** What the repair could not do, once the rest is done. */
export function unrepaired(o: Observation) {
  const { left } = o.repair!;
  const open = o.workers.find((w) => w.status !== "verified");
  if (open) {
    o.status = "pending";
    o.reason = ("worker " + open.name + ": not repaired yet, " +
      (open.reason || "run the same command again")).slice(0, 160);
  } else if (left.length) {
    const at = left.find((w) => w.lasting === "permanent") ?? left[0];
    o.status = at.lasting === "permanent" ? "blocked" : "pending";
    o.reason = ("left as it is: " +
      [at, ...left.filter((w) => w !== at)].map((w) => w.name).join(", ") +
      ": " + at.reason).slice(0, 160);
  }
  return o.status !== "progress";
}
