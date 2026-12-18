import { request as post } from "node:http";
import { z } from "npm:zod@4";
import { Channel } from "./remote.ts";
import {
  bytes,
  check,
  id,
  type Journal,
  type Layout,
  memberServer,
  release,
  unit,
} from "./state.ts";
import { type Guest, observe } from "./install.ts";

// Pinned Swamp operations, made by serve itself (`hubTransport`). A null member
// means authoritative absence. Only transport unavailability is retried. Never
// retry token creation.
export type HubRequest =
  | { op: "federation.member.get" | "federation.token.list"; name: string }
  | { op: "federation.token.create"; name: string; duration: "10m" };
export type Hub = (
  origin: string,
  request: HubRequest,
  signal: AbortSignal,
) => Promise<unknown>;
export class Unavailable extends Error {}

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
): Promise<unknown> {
  if (op !== "federation.member.get" && op !== "federation.token.list") {
    throw new Error("not a Hub read");
  }
  return z.object({ hub: z.literal(hubName), data: z.unknown() }).parse(
    await hubTransport(origin, { op, name }, signal),
  ).data;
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
    swampVersion: z.literal(release.version),
    authMode: z.literal("token"),
    tls: z.literal(true),
    remoteOnly: z.literal(false),
    workers: z.object({ total: z.literal(0) }),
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
              }, Math.min(3000, this.c.remaining()));
            });
            const result = await Promise.race([
              timeout,
              this.hub(this.c.config.hub, req, controller.signal),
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
      version: z.literal(release.version),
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
    const active = m.live.instances.filter((i) => v.now - i.lastSeenAt < 90000);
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
