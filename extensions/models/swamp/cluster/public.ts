/**
 * A cluster's public address: the provider's load balancer in front of the
 * member serve, whose dashboard people open with a Swamp Club sign-in. It is
 * put on a cluster that stands, and is no part of its desired spec: the
 * journal holds it, and every other operation keeps the serve as it says.
 *
 * The steps of cluster-public, in order: `publicOpen` (the address),
 * `publicServe` (the serve behind it), `publicApprove` (a person approves the
 * serve at Swamp Club, the first time) and `publicFinish`, which asks the
 * address itself, and puts back what was there when any of it did not work.
 * `publicClose` takes it all away.
 */
import { z } from "npm:zod@4";
import type { PublicAddress } from "../../provider/contract/contract.ts";
import {
  awaitSignIn,
  publicPort,
  publishMember,
  type SignIn,
  unpublishMember,
} from "../serve/publish.ts";
import type { Runtime } from "../serve/runtime.ts";
import { id } from "../serve/state.ts";
import { attempt, reason, runtime } from "./controller.ts";
import { type Context, provider, say } from "./provider.ts";
import { type Controller, current, simulatedAt } from "./setup.ts";
import {
  accessOf,
  locked,
  type Public,
  type PublicRecord,
  publicRecord,
  publicWanted,
  requireApply,
  save,
  type State,
} from "./state.ts";
import { serveIdentity } from "./validation.ts";

const whoami = z.object({
  collectiveToken: z.boolean().optional(),
  scopes: z.array(z.string()).optional(),
});
const HOW = "make a new one with swamp auth token create";
/**
 * Refuse a key the serve would stop on, while nothing is touched yet. A serve
 * needs `serve:*` to run and `oauth:manage` to register its sign-in client.
 */
async function keyFits(c: Controller, context: Context, out: Outside) {
  say(context, "Checking the shared Swamp Club key");
  const { vault, key } = c.sources.club;
  const value = await context.vaultService?.get(vault, key).catch(() => "");
  if (!value) return;
  const scopes = await out.scopes(value.trim());
  // No answer: the serve finds out, and says why it stopped.
  if (scopes === undefined) return;
  requireApply(scopes, "Swamp Club refuses the shared key: " + HOW);
  const lacks = ["serve:*", "oauth:manage"].filter((x) =>
    !scopes.includes(x) && !(x === "serve:*" && scopes.includes("*"))
  );
  requireApply(
    !lacks.length,
    "the shared Swamp Club key lacks " + lacks.join(" and ") + ": " + HOW,
  );
}

/** What reaches outside this package, for tests. */
export interface Outside {
  publish: typeof publishMember;
  await: typeof awaitSignIn;
  unpublish: typeof unpublishMember;
  /**
   * What the shared Swamp Club key may do: its scopes, null when Swamp Club
   * refuses it, undefined when it gives no answer to go by.
   */
  scopes(key: string): Promise<string[] | null | undefined>;
  /** The status a GET of the address answers with, or null for no answer. */
  status(url: string): Promise<number | null>;
  sleep(ms: number): Promise<void>;
}
const outside: Outside = {
  publish: publishMember,
  await: awaitSignIn,
  unpublish: unpublishMember,
  async scopes(key) {
    try {
      const r = await fetch("https://swamp-club.com/api/whoami", {
        headers: { "x-api-key": key },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 401) {
        await r.body?.cancel();
        return null;
      }
      const said = whoami.safeParse(await r.json());
      if (!r.ok || !said.success) return undefined;
      const { collectiveToken, scopes = [] } = said.data;
      // A person's own key runs a serve without that scope.
      return collectiveToken ? scopes : ["serve:*", ...scopes];
    } catch {
      return undefined;
    }
  },
  async status(url) {
    try {
      const r = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      await r.body?.cancel();
      return r.status;
    } catch {
      return null;
    }
  },
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};
/** Each is one or a few of the 100 provider or SSH calls a method may make. */
/**
 * A load balancer and its name can take minutes to work after the provider
 * says they are made. Giving up takes the address away again, with the
 * approval someone gave it, so there is time: this long, or this many looks.
 */
const PATIENCE_MS = 15 * 60000;
const ADDRESS_TRIES = 180;
const APPROVAL_TRIES = 13;
const CHECK_TRIES = 90;
/** The first install of HAProxy, over a slow mirror. */
const MEMBER_MS = 600000;

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const ofCluster = ({ plan }: Controller) => ({
  environment: plan.environment,
  cluster: plan.cluster,
});

/** The provider's word on the address, once nothing is under way. */
async function settled(
  ask: () => Promise<PublicAddress>,
  c: Controller,
  out: Outside,
) {
  let a: PublicAddress | undefined;
  const until = Date.now() + PATIENCE_MS;
  for (let i = 0; i < ADDRESS_TRIES && (!a || a.state === "pending"); i++) {
    if (Date.now() > until) break;
    if (a) await out.sleep(5000);
    a = await ask();
    requireApply(
      same(a.cluster, ofCluster(c)),
      "provider broke the contract: another cluster's address",
    );
  }
  requireApply(a!.state !== "pending", "the address is still being changed");
  requireApply(
    a!.state !== "failed",
    "address: " + (a!.diagnostic ?? "failed at the provider"),
  );
  return a!;
}

/** Take the address away at the provider, if there is one to take. */
export async function dropAddress(
  c: Controller,
  s: State,
  context: Context,
  out: Outside = outside,
) {
  if (!s.public) return;
  const p = provider(context, c.target.behavior);
  const a = await settled(() => p.deletePublicAddress(ofCluster(c)), c, out);
  requireApply(a.state === "absent", "the address is still there");
  delete s.public;
  await save(c.root, s);
}

type Step = (p: {
  c: Controller;
  s: State;
  context: Context;
  out: Outside;
}) => Promise<Partial<PublicRecord>>;

/** One step under the cluster's lock. What stops it is a record. */
async function step(
  root: string,
  phase: PublicRecord["phase"],
  run: string,
  context: Context,
  out: Outside,
  act: Step,
): Promise<PublicRecord> {
  const simulated = await simulatedAt(root);
  let held: Public | undefined;
  const end = (fields: Partial<PublicRecord>) =>
    publicRecord.parse({
      simulated,
      run: id.parse(run),
      phase,
      reason: "",
      hostname: held?.hostname ?? null,
      admins: held?.admins ?? [],
      collectives: held?.collectives ?? [],
      signIn: null,
      at: new Date().toISOString(),
      ...fields,
    });
  try {
    return await locked(root, async (s) => {
      held = s.public;
      requireApply(!s.owner, "controller busy");
      requireApply(!s.destroying, "destroy in progress");
      requireApply(!s.destroyed, "cluster destroyed");
      requireApply(!s.restoring, "restore in progress");
      requireApply(!s.upgrading, "upgrade in progress");
      requireApply(!s.rotating, "rotation in progress");
      const c = await current(root, s.scope);
      try {
        const done = await act({ c, s, context, out });
        held = s.public ?? held;
        return end(done);
      } catch (error) {
        held = s.public ?? held;
        const why = reason(error).slice(0, 160);
        if (s.public?.run !== run || s.public.phase === "open") {
          return end({ status: "refused", reason: why });
        }
        // What stopped it first, for the end, which puts things back.
        s.public.reason ??= why;
        await save(root, s);
        return end({ status: "stopped", reason: why });
      }
    });
  } catch (error) {
    return end({ status: "refused", reason: reason(error).slice(0, 160) });
  }
}
/** The address this run works on. */
function under(s: State, run: string) {
  requireApply(s.public?.run === run, "no public address of this run");
  return s.public;
}
/** The member as the journal's `public` has it, for this run alone. */
async function member(c: Controller, s: State, context: Context) {
  const { run } = s.public!;
  const r = await runtime(
    c,
    s,
    attempt(s, crypto.randomUUID(), "validate"),
    context,
    (actual) => !actual.owner && actual.public?.run === run,
    { opening: true },
  );
  const input = { ...s.binding!, target: r.config.target };
  return [input, { ...r, deadlineMs: MEMBER_MS } as Runtime] as const;
}
/** What the member may run with from now on, saved before it is touched. */
async function change(c: Controller, s: State, next: Partial<Public>) {
  const p = s.public!;
  const now = accessOf(p);
  if (now && !p.had.some((h) => same(h, now))) {
    p.had = [...p.had, now].slice(-8);
  }
  Object.assign(p, next);
  await save(c.root, s);
}
export const publicInput = publicWanted.extend({ run: id });

/** The address: asked for, or the one there is, and the journal's from now. */
export function publicOpen(
  root: string,
  input: z.infer<typeof publicInput>,
  context: Context,
  out: Outside = outside,
) {
  const { run, ...wanted } = publicInput.parse(input);
  return step(root, "address", run, context, out, async ({ c, s }) => {
    requireApply(
      s.initialization === "ready" && s.memberId && s.binding && s.target,
      "no enrolled member: apply the cluster first",
    );
    const p = provider(context, c.target.behavior);
    requireApply(
      (await p.capabilities()).features.includes("public-address"),
      "the provider " + c.target.behavior + " gives no public addresses",
    );
    // A serve that was public has its client already.
    if (!s.public?.last) await keyFits(c, context, out);
    // Journaled before the provider makes anything, so a destroy finds it.
    const now = accessOf(s.public);
    s.public = {
      run,
      phase: "address",
      ...wanted,
      had: [
        ...s.public?.had ?? [],
        // A change that did not end may have left the serve with it.
        ...now && !same(now, s.public?.last) ? [now] : [],
      ].slice(-8),
      ...s.public?.last ? { last: s.public.last } : {},
      ...s.public?.hostname ? { hostname: s.public.hostname } : {},
    };
    await save(c.root, s);
    say(context, "Provisioning an address in the provider");
    const a = await settled(
      () =>
        p.ensurePublicAddress({
          cluster: ofCluster(c),
          ...c.target.network === undefined
            ? {}
            : { network: c.target.network },
          to: serveIdentity(c.plan),
          port: publicPort,
        }),
      c,
      out,
    );
    requireApply(
      a.state === "running" && a.hostname && a.source,
      "provider broke the contract: ensurePublicAddress",
    );
    const { hostname, source } = a;
    s.public = { ...s.public, hostname, source: z.ipv4().parse(source) };
    await save(c.root, s);
    return { status: "progress" };
  });
}

const waiting = (at: SignIn): Partial<PublicRecord> =>
  at.state === "waiting"
    ? { status: "waiting", signIn: { url: at.url, code: at.code } }
    : { status: "progress" };

/** Why a serve did not stay up, for a person. */
const STOPPED: Record<Extract<SignIn, { state: "stopped" }>["why"], string> = {
  "key-scope": "its Swamp Club key lacks a scope, " + HOW,
  people: "Swamp Club could not look up the people to let in",
  "not-signed-in": "Swamp Club refused its key",
  unknown: "its machine has the log (journalctl -u swamp-serve)",
};

/** The serve behind the address. `waiting`: a person has to approve it. */
export function publicServe(
  root: string,
  { run }: { run: string },
  context: Context,
  out: Outside = outside,
) {
  return step(root, "serve", run, context, out, async ({ c, s }) => {
    requireApply(under(s, run).source, "the address is not up");
    await change(c, s, { phase: "sign-in" });
    say(context, "Putting the serve behind {hostname}", {
      hostname: s.public!.hostname!,
    });
    const [input, r] = await member(c, s, context);
    let at = await out.publish(input, r);
    if (at.state === "starting") at = await out.publish(input, r);
    if (at.state === "stopped") {
      requireApply(false, "the serve stopped at its start: " + STOPPED[at.why]);
    }
    return waiting(at);
  });
}

/** Wait about ten minutes for the approval. */
export function publicApprove(
  root: string,
  { run }: { run: string },
  context: Context,
  out: Outside = outside,
) {
  return step(root, "sign-in", run, context, out, async ({ c, s }) => {
    requireApply(under(s, run).phase === "sign-in", "the serve is not public");
    say(context, "Waiting for your approval at Swamp Club");
    const [input, r] = await member(c, s, context);
    for (let i = 0; i < APPROVAL_TRIES; i++) {
      const at = await out.await(input, r);
      if (at.state === "ready") return { status: "progress" };
      requireApply(
        at.state !== "stopped",
        "the serve stopped: its code was not approved in time, or refused",
      );
    }
    requireApply(false, "nobody approved the sign-in in time");
    return {};
  });
}

/** The member as it was before `public`, and no address. */
async function away(
  c: Controller,
  s: State,
  context: Context,
  out: Outside,
) {
  say(context, "Taking the address away again");
  await change(c, s, { phase: "closing" });
  await out.unpublish(...await member(c, s, context));
  await dropAddress(c, s, context, out);
}

/**
 * The end: the address answers, and lets nobody in without a sign-in. When it
 * does not, or an earlier step stopped, the cluster gets back what it had: the
 * address with the people it had before, or none.
 */
export function publicFinish(
  root: string,
  { run }: { run: string },
  context: Context,
  out: Outside = outside,
) {
  return step(root, "finish", run, context, out, async ({ c, s }) => {
    const p = under(s, run);
    if (p.phase === "open") return { status: "open" };
    let why = p.reason ?? "it stopped before its serve was public";
    if (p.phase === "sign-in" && !p.reason) {
      const at = await out.await(...await member(c, s, context));
      if (at.state === "ready") {
        say(context, "Waiting for {hostname} to answer", {
          hostname: p.hostname!,
        });
        const of = "https://" + p.hostname;
        let ready: number | null = null, api: number | null = null;
        const until = Date.now() + PATIENCE_MS;
        for (let i = 0; i < CHECK_TRIES && Date.now() < until; i++) {
          if (i) await out.sleep(10000);
          ready = await out.status(of + "/ready");
          api = await out.status(of + "/api/v1/health");
          if (ready === 200) break;
        }
        if (ready === 200 && api === 401) {
          s.public = { ...p, phase: "open", last: accessOf(p), had: [] };
          await save(c.root, s);
          return { status: "open" };
        }
        why = ready === 200
          ? "the address does not ask for a sign-in"
          : "the address does not answer (" + (ready ?? "no reply") + ")";
      } else why = "nobody approved the sign-in in time";
    }
    if (!p.last) {
      await away(c, s, context, out);
      return { status: "closed", reason: why };
    }
    // The address is the same one: only who gets in goes back.
    await change(c, s, { phase: "sign-in", ...p.last });
    const at = await out.publish(...await member(c, s, context));
    requireApply(at.state === "ready", "the serve is not back yet: " + why);
    const { reason: _, ...kept } = s.public!;
    s.public = { ...kept, phase: "open", had: [] };
    await save(c.root, s);
    return { status: "kept", reason: why };
  });
}

/** Take the address away: the serve is reached the way it was before. */
export function publicClose(
  root: string,
  { run }: { run: string },
  context: Context,
  out: Outside = outside,
) {
  return step(root, "close", run, context, out, async ({ c, s }) => {
    if (s.public) {
      await change(c, s, { run: id.parse(run) });
      await away(c, s, context, out);
    }
    return { status: "closed" };
  });
}
