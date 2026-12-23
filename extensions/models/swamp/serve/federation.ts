import { request as post } from "node:http";
import { z } from "npm:zod@4";
import {
  callShared,
  writtenRecords,
} from "../../provider/contract/contract.ts";
import { Channel } from "./remote.ts";
import {
  buildVersion,
  bytes,
  check,
  type HubFederation,
  hubFederation,
  id,
  type Journal,
  type Layout,
  memberServer,
  pinOf,
  unit,
} from "./state.ts";
import { type Guest, observe } from "./install.ts";
import { DeliveryError } from "./deliver.ts";

// Pinned Swamp operations, made by serve itself (`hubTransport`). A null member
// means authoritative absence. Only transport unavailability is retried. Never
// retry token creation.
export type HubRequest =
  | {
    op:
      | "federation.member.get"
      | "federation.token.list"
      | "federation.token.revoke"
      | "federation.member.remove";
    name: string;
  }
  | { op: "federation.token.create"; name: string; duration: "10m" };
export type Hub = (
  origin: string,
  request: HubRequest,
  signal: AbortSignal,
) => Promise<unknown>;
export class Unavailable extends Error {}

/**
 * The live Hub: its own `@ehazlett/swamp/federation` behavior, run on the
 * Hub (the workflow runs there). Reads return the same data as serve's
 * transport. `mint` puts the join token straight into the Hub's vault key:
 * no method here returns a token, and serve's delivery reads it from there.
 */
export interface HubAccess {
  /** The Hub's own name, from its member list. */
  name(): Promise<string>;
  /** `{ now, member }`: the member, or null when the Hub has none. */
  memberGet(name: string): Promise<unknown>;
  /** `{ tokens }`: the member's unused join tokens, without a token. */
  tokenList(name: string): Promise<unknown>;
  /** A single-use join token, into the vault key. Its expiry. */
  mint(name: string): Promise<{ expiresAt: string }>;
  /** Revoke the member's unused token and delete its vault key. */
  revoke(name: string): Promise<void>;
  /** Delete the vault key of the member's used token. */
  forget(name: string): Promise<void>;
  /** Remove the member: its credential stops checking in. */
  remove(name: string): Promise<void>;
}

interface HubContext {
  runModel?: (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    | { ok: true; resources: { name: string; version?: number }[] }
    | { ok: false; error: { message: string } }
  >;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<
    { name: string; version?: number; attributes: Record<string, unknown> }[]
  >;
  queryData?: (predicate: string) => Promise<unknown[]>;
}

const fedTime = z.iso.datetime();
const fedMember = z.object({
  memberId: z.string(),
  name: z.string(),
  role: z.enum(["hub", "member"]),
  status: z.string(),
  removedAt: fedTime.nullable(),
  fingerprint: z.record(z.string(), z.unknown()).nullable(),
  instances: z.array(z.object({
    instanceId: z.string(),
    lastSeenAt: fedTime,
    startedAt: fedTime.nullable(),
    ready: z.boolean().nullable(),
  })),
});

/**
 * Serve's live Hub access: the Hub's federation behavior through
 * `context.runModel`, so it works where the method runs on the Hub's
 * orchestrator. Each call is one `runModel` call. A Hub serve that cannot be
 * reached (`unavailable`, `timeout`) is {@link Unavailable}.
 */
export function federationHub(
  context: HubContext,
  f: HubFederation,
  /** The join token's life. Tests shorten it to see one expire. */
  tokenDuration: "10m" | "1m" = "10m",
): HubAccess {
  const ref = hubFederation.parse(f);
  let hubName: string | undefined;
  async function run(
    method: string,
    args: Record<string, unknown>,
    spec: string,
  ) {
    if (!context.runModel) {
      throw new Error("Hub calls need the orchestrator");
    }
    const result = await callShared(context.runModel, {
      definition: ref.behavior,
      method,
      arguments: args,
    });
    if (!result.ok) {
      if (
        /swamp serve member: (unavailable|timeout)\b/.test(
          String(result.error?.message),
        )
      ) throw new Unavailable();
      throw new Error("the Hub refused " + method);
    }
    // The Hub's lists are one record for every member: another cluster's
    // newer list is not this call's answer.
    const found = await writtenRecords(
      context,
      ref.behavior,
      spec,
      result.resources,
    );
    check(found.length === 1);
    return found[0].attributes;
  }
  const token = z.object({
    memberName: z.string(),
    state: z.enum(["unused", "used", "revoked", "expired"]),
    expiresAt: fedTime,
  });
  return {
    async name() {
      if (hubName) return hubName;
      const { members } = z.object({ members: z.array(fedMember) }).parse(
        await run("listMembers", {}, "members"),
      );
      const hubs = members.filter((m) => m.role === "hub");
      check(hubs.length === 1);
      return hubName = hubs[0].name;
    },
    async memberGet(name) {
      const r = z.object({
        name: z.literal(name),
        observedAt: fedTime,
        member: fedMember.nullable(),
      }).parse(await run("getMember", { member: name }, "member"));
      const m = r.member;
      return {
        now: r.observedAt,
        member: m && {
          memberId: m.memberId,
          name: m.name,
          role: m.role,
          status: m.status,
          ...m.removedAt ? { removedAt: m.removedAt } : {},
          fingerprint: m.fingerprint ?? {},
          live: {
            instances: m.instances.map((i) => ({
              instanceId: i.instanceId,
              lastSeenAt: i.lastSeenAt,
              runtime: i.startedAt
                ? { startedAt: i.startedAt, ready: i.ready ?? false }
                : null,
            })),
          },
        },
      };
    },
    async tokenList(name) {
      const { tokens } = z.object({ tokens: z.array(token) }).parse(
        await run("listTokens", {}, "tokens"),
      );
      return {
        tokens: tokens
          .filter((t) => t.memberName === name && t.state === "unused")
          .map(({ memberName, expiresAt }) => ({ memberName, expiresAt })),
      };
    },
    async mint(name) {
      const t = token.extend({
        vault: z.object({
          vault: z.literal(ref.vault),
          key: z.literal(ref.key),
        }),
      }).parse(
        await run(
          "mintToken",
          {
            member: name,
            vault: ref.vault,
            key: ref.key,
            duration: tokenDuration,
          },
          "token",
        ),
      );
      check(t.memberName === name && t.state === "unused");
      return { expiresAt: t.expiresAt };
    },
    async revoke(name) {
      await run("revokeToken", { member: name }, "token");
    },
    async forget(name) {
      await run("forgetToken", { member: name }, "token");
    },
    async remove(name) {
      await run("removeMember", { member: name }, "member");
    },
  };
}

// Serve's own Hub transport: serve makes every Hub request, so the join token
// that `federation.token.create` returns reaches no caller's code. Simulation
// only: a direct connection to a loopback origin, one request, no ambient
// proxy or redirects. A 503 or a broken connection is Unavailable.
export const hubTransport: Hub = (origin, body, signal) =>
  new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    if (!port || origin !== "http://127.0.0.1:" + port) {
      return reject(new Error());
    }
    const req = post({
      hostname: "127.0.0.1",
      port,
      method: "POST",
      path: "/federation",
      agent: false,
      signal,
      headers: { "content-type": "application/json" },
    }, (res) => {
      const chunks: Uint8Array[] = [];
      let length = 0;
      res.on("data", (chunk: Uint8Array) => {
        length += chunk.length;
        if (length > 131072) {
          reject(new Error());
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", () => reject(new Unavailable()));
      res.on("end", () => {
        if (res.statusCode === 503 || !res.complete) {
          return reject(new Unavailable());
        }
        if (res.statusCode !== 200) return reject(new Error());
        try {
          const data = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
          resolve(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
          );
        } catch {
          reject(new Error());
        }
      });
    });
    req.on("error", () => reject(new Unavailable()));
    req.end(JSON.stringify(body));
  });

/**
 * One read from the Hub, through serve's transport: the member record or the
 * token reservations, never a token. Returns the reply's `data` after
 * checking the Hub's name.
 */
export async function readHub(
  origin: string,
  hubName: string,
  op: "federation.member.get" | "federation.token.list",
  name: string,
  signal: AbortSignal,
  /** The live Hub, in place of the loopback transport. */
  live?: HubAccess,
): Promise<unknown> {
  if (op !== "federation.member.get" && op !== "federation.token.list") {
    throw new Error("not a Hub read");
  }
  return z.object({ hub: z.literal(hubName), data: z.unknown() }).parse(
    live ? await liveRead(live, op, name) : await hubTransport(
      origin,
      { op, name },
      signal,
    ),
  ).data;
}
/**
 * One write to the Hub, for a cluster's destroy: revoke the member's unused
 * join token, or remove the member. Through serve's transport in the
 * simulation, the Hub's federation behavior live. Nothing comes back.
 */
export async function writeHub(
  origin: string,
  hubName: string,
  op: "federation.token.revoke" | "federation.member.remove",
  name: string,
  signal: AbortSignal,
  live?: HubAccess,
): Promise<void> {
  if (op !== "federation.token.revoke" && op !== "federation.member.remove") {
    throw new Error("not a Hub write");
  }
  if (live) {
    if (op === "federation.token.revoke") await live.revoke(name);
    else await live.remove(name);
    return;
  }
  z.object({ hub: z.literal(hubName) }).parse(
    await hubTransport(origin, { op, name }, signal),
  );
}
async function liveRead(
  live: HubAccess,
  op: "federation.member.get" | "federation.token.list",
  name: string,
) {
  return {
    hub: await live.name(),
    data: op === "federation.member.get"
      ? await live.memberGet(name)
      : await live.tokenList(name),
  };
}
/** A delivery that certainly left nothing on the member. */
function undelivered(error: unknown) {
  return error instanceof DeliveryError &&
    (error.sent === 0 || !["timeout", "failed"].includes(error.code));
}
export class Reconcile extends Error {}
export class Waiting extends Error {}
const time = z.iso.datetime({ precision: 3 }).transform((s) => Date.parse(s));
const detail = z.object({
  memberId: id,
  name: z.string(),
  role: z.literal("member"),
  removedAt: z.never().optional(),
  status: z.enum(["online", "stale", "offline"]),
  fingerprint: z.object({
    // Of a known build: which one is checked in `confirm`.
    swampVersion: buildVersion,
    authMode: z.literal("token"),
    tls: z.literal(true),
    // As the member's serve last reported it: checked in `confirm`.
    remoteOnly: z.boolean(),
    workers: z.object({ total: z.int().nonnegative() }),
  }),
  live: z.object({
    instances: z.array(
      z.object({
        instanceId: id,
        lastSeenAt: time,
        runtime: z.object({ startedAt: time, ready: z.boolean() }).nullable(),
      }),
    ),
  }),
});
const link = z.object({
  state: z.enum(["joining", "joined", "unjoined", "refused", "mismatched"]),
  hubUrl: z.string().nullable(),
  configuredHubUrl: z.string(),
  hubName: z.string().nullable(),
  memberName: z.string().nullable(),
  // swamp says null until the member has joined.
  memberId: id.nullish(),
  instances: z.array(
    z.object({
      instanceId: id,
      startedAt: time,
      stoppedAt: time.nullable(),
      result: z.string().nullable(),
      lastSuccessAt: time.nullish(),
    }),
  ),
});
const view = z.object({ now: time, member: detail.nullable() });
type View = z.infer<typeof view>;

export class Federation {
  constructor(
    readonly c: Channel,
    readonly hub: Hub,
    readonly now: () => number,
    /** Under the live setting: the Hub's own federation behavior. */
    readonly live?: HubAccess,
  ) {}
  private async call(req: HubRequest) {
    for (let i = 0;; i++) {
      try {
        return await this.c.dispatch(async () => {
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeout = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Unavailable());
                controller.abort();
              }, Math.min(this.live ? 60000 : 3000, this.c.remaining()));
            });
            const live = this.live;
            if (live && req.op === "federation.token.create") {
              throw new Error("the live Hub mints into its vault");
            }
            const result = await Promise.race([
              timeout,
              live
                ? liveRead(
                  live,
                  req.op as "federation.member.get" | "federation.token.list",
                  req.name,
                )
                : this.hub(this.c.config.hub, req, controller.signal),
            ]);
            return z.object({
              hub: z.literal(this.c.config.hubName),
              data: z.unknown(),
            }).parse(result).data;
          } finally {
            clearTimeout(timer);
          }
        });
      } catch (error) {
        if (
          !(error instanceof Unavailable) || i >= 2 ||
          req.op === "federation.token.create"
        ) throw error;
        const delay = 10 * 2 ** i;
        if (!this.c.hasTime(delay)) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!this.c.hasTime()) throw error;
      }
    }
  }
  async read() {
    const result = view.parse(
      await this.call({
        op: "federation.member.get",
        name: this.c.config.member,
      }),
    );
    check(Math.abs(result.now - this.now()) <= 5000);
    if (result.member) check(result.member.name === this.c.config.member);
    return result;
  }
  async issue(j: Journal) {
    const name = this.c.config.member;
    const inventory = z.object({
      tokens: z.array(z.object({ memberName: z.string() })),
    })
      .parse(await this.call({ op: "federation.token.list", name }));
    check(!inventory.tokens.some((t) => t.memberName === name));
    check((await this.read()).member === null);
    await j.advance({ phase: "issuing" });
    const issued = z.object({
      token: z.object({ memberName: z.literal(name), expiresAt: time }),
      joinToken: z.string().regex(/^[\x21-\x7e]{1,4096}$/),
    })
      .parse(
        await this.call({
          op: "federation.token.create",
          name,
          duration: "10m",
        }),
      );
    const expires = issued.token.expiresAt;
    check(expires > this.now() && expires <= this.now() + 605000);
    const secret = bytes(issued.joinToken);
    try {
      await this.c.putSecret("join", secret);
    } finally {
      secret.fill(0);
    }
    await j.advance({ phase: "staged", expires });
  }
  /**
   * Under the live setting: the Hub's federation behavior mints the token
   * into its vault key, and serve's delivery streams it from there into the
   * member's join file. No step here holds it. From `issuing` with no join
   * file on the member it delivers again: the Hub's one unused token, still
   * in the vault, or a new one when there is none. A delivery that certainly
   * left nothing on the member revokes the token (and its vault key).
   */
  async issueLive(j: Journal, join: () => Promise<Uint8Array>) {
    const live = this.live!;
    const name = this.c.config.member;
    const inventory = z.object({
      tokens: z.array(z.object({ memberName: z.string(), expiresAt: time })),
    }).parse(await this.call({ op: "federation.token.list", name }));
    const reserved = inventory.tokens.filter((t) => t.memberName === name);
    check((await this.read()).member === null);
    if (j.state.phase === "client") {
      check(!reserved.length);
      await j.advance({ phase: "issuing" });
    }
    check(j.state.phase === "issuing" && reserved.length <= 1);
    const expires = reserved.length ? reserved[0].expiresAt : time.parse(
      (await this.c.dispatch(() => live.mint(name))).expiresAt,
    );
    check(expires > this.now() && expires <= this.now() + 605000);
    let secret: Uint8Array | undefined;
    try {
      secret = (await join()).slice();
      await this.c.putSecret("join", secret);
    } catch (error) {
      if (error instanceof DeliveryError && undelivered(error)) {
        await this.c.dispatch(() => live.revoke(name)).catch(() => {});
      }
      throw error;
    } finally {
      secret?.fill(0);
    }
    await j.advance({ phase: "staged", expires });
  }
  /**
   * Under the live setting: the member's join token expired before the member
   * joined (the Hub out of its reach for longer than the token's life). The
   * serve is stopped, since swamp reads the token only when it starts; a new
   * token replaces the old one at the Hub (a mint replaces a member's token,
   * expired or not) and in the vault key, and is delivered over the join file.
   * The journal keeps its phase with the new expiry, and `configure` starts
   * the serve again. Never once the Hub knows the member.
   */
  async renewLive(j: Journal, g: Guest, join: () => Promise<Uint8Array>) {
    const live = this.live!;
    const name = this.c.config.member;
    check(
      ["staged", "configured", "started"].includes(j.state.phase) &&
        j.state.expires! <= this.now() && g.link !== "joined",
    );
    check((await this.read()).member === null);
    if (g.running) {
      await this.c.apply("stop", "systemctl", "stop", unit);
      check(!(await observe(this.c)).running);
    }
    const expires = time.parse(
      (await this.c.dispatch(() => live.mint(name))).expiresAt,
    );
    check(expires > this.now() && expires <= this.now() + 605000);
    let secret: Uint8Array | undefined;
    try {
      secret = (await join()).slice();
      await this.c.putSecret("join", secret);
    } catch (error) {
      if (error instanceof DeliveryError && undelivered(error)) {
        await this.c.dispatch(() => live.revoke(name)).catch(() => {});
      }
      throw error;
    } finally {
      secret?.fill(0);
    }
    await j.renew(expires);
  }
  /** Under the live setting: the used token's vault key goes. */
  async forget() {
    const live = this.live!;
    await this.c.dispatch(() => live.forget(this.c.config.member));
  }
  async configure(j: Journal, g: Guest) {
    const c = this.c;
    if (j.state.phase === "issuing") {
      if (!g.token) throw new Reconcile();
      await c.inspectFile("join");
      // A delivery whose reply was lost leaves no controller copy. Reconcile only
      // an exclusive, validated stage with a matching unused Hub reservation.
      const name = c.config.member;
      const { tokens } = z.object({
        tokens: z.array(z.object({ memberName: z.string(), expiresAt: time })),
      })
        .parse(await this.call({ op: "federation.token.list", name }));
      const matches = tokens.filter((t) => t.memberName === name);
      check(
        matches.length === 1 && matches[0].expiresAt <= this.now() + 605000,
      );
      await j.advance({ phase: "staged", expires: matches[0].expiresAt });
    }
    if (j.state.phase === "staged") {
      check(
        !g.running && g.link === "unjoined" && g.token &&
          j.state.expires! > this.now(),
      );
      await c.inspectFile("join");
      if (!g.configuredHub) {
        await c.apply(
          "join",
          "swamp",
          "serve",
          "hub",
          "join",
          c.config.hub,
          "--token-file",
          c.path("join"),
        );
        g = await observe(c);
      }
      check(g.configuredHub === c.config.hub);
      await j.advance({ ...j.state, phase: "configured" });
    }
    check(g.configuredHub === c.config.hub);
    if (j.state.phase !== "confirmed" && g.link !== "joined") {
      check(g.token && j.state.expires! > this.now());
      await c.inspectFile("join");
    }
    if (!g.running) {
      if (j.state.phase === "confirmed") check(g.link === "joined");
      await c.apply("start", "systemctl", "enable", "--now", unit);
    }
    if (j.state.phase === "configured") {
      await j.advance({ ...j.state, phase: "started" });
    }
  }
  async local() {
    const r = z.object({
      ready: z.literal(true),
      authenticated: z.literal(true),
      tls: z.literal(true),
      instanceId: id,
      startedAt: time,
      version: z.literal(pinOf(this.c.config).version),
      link,
    })
      .parse(
        await this.c.exec(
          "probe",
          ...memberFlags(this.c.config.layout),
          "serve",
          "hub",
        ),
      );
    const l = r.link;
    check(l.configuredHubUrl === this.c.config.hub);
    if (l.state === "joining" || l.state === "unjoined") throw new Waiting();
    check(
      l.state === "joined" && l.hubUrl === this.c.config.hub &&
        l.hubName === this.c.config.hubName &&
        l.memberName === this.c.config.member && l.memberId,
    );
    const rows = l.instances.filter((x) => x.instanceId === r.instanceId);
    check(
      rows.length === 1 && rows[0].startedAt === r.startedAt &&
        rows[0].stoppedAt === null,
    );
    const instance = rows[0];
    if (instance.result !== "ok" || instance.lastSuccessAt == null) {
      throw new Waiting();
    }
    check(
      instance.lastSuccessAt >= r.startedAt &&
        instance.lastSuccessAt <= this.now() + 5000,
    );
    return {
      memberId: l.memberId,
      instanceId: r.instanceId,
      startedAt: r.startedAt,
    };
  }
  async confirm(local: Awaited<ReturnType<Federation["local"]>>, v: View) {
    if (!v.member) throw new Waiting();
    const m = v.member;
    check(m.memberId === local.memberId);
    if (m.status !== "online") throw new Waiting();
    // A fingerprint from before a restart that switched remote-only or the
    // build: the restarted serve has not checked in yet.
    if (
      m.fingerprint.remoteOnly !== (this.c.config.remoteOnly === true) ||
      m.fingerprint.swampVersion !== pinOf(this.c.config).version
    ) throw new Waiting();
    // An instance the Hub last saw before this one started is a serve that
    // stopped then (a restart): not a second serve of this member.
    const active = m.live.instances.filter((i) =>
      v.now - i.lastSeenAt < 90000 &&
      (i.instanceId === local.instanceId ||
        i.lastSeenAt > local.startedAt + 1000)
    );
    if (!active.length) throw new Waiting();
    const [i] = active;
    check(
      active.length === 1 && i.instanceId === local.instanceId &&
        i.lastSeenAt <= v.now &&
        i.runtime?.ready === true &&
        // The Hub has the start time the serve reported in its check-in,
        // the member its own record of it: swamp takes the two a moment
        // apart (1 ms in practice). The instance ID is the identity.
        Math.abs(i.runtime.startedAt - local.startedAt) <= 1000 &&
        i.lastSeenAt >= local.startedAt - 1000,
    );
    const after = await this.local();
    check(
      after.memberId === local.memberId &&
        after.instanceId === local.instanceId &&
        after.startedAt === local.startedAt,
    );
  }
}
export const memberFlags = ({ root }: Layout) =>
  [
    "--server",
    memberServer,
    "--ca-cert",
    root + "/ca",
    "--token-file",
    root + "/access",
    "--json",
  ] as const;
