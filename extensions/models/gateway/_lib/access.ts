/**
 * Who may reach a load balancer through the edges: one list of IPv4 subnets
 * per load balancer, kept beside the route and port tables it applies to.
 *
 * A load balancer without an entry is public. That is what lets this ship in
 * any order; an entry with no rules lets nobody in, so the two are never the
 * same thing, and a table that can't be read is an error, not an empty one.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type EdgePort, LbName } from "./edgeports.ts";
import type { GatewayRoute } from "./gateway.ts";

export const ANYONE = "0.0.0.0/0";
export const MAX_RULES = 100;
const NOTE_CHARS = 200;

/**
 * An IPv4 subnet in its one spelling: a bare address is a /32, and an address
 * with host bits set is refused, naming the network it is probably meant to be.
 */
export function subnet(text: string): string {
  const m = text.trim().match(
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/,
  );
  const parts = m?.slice(1, 5) ?? [];
  const bits = m?.[5] ?? "32";
  if (
    !m || [...parts, bits].some((p) => p.length > 1 && p.startsWith("0")) ||
    parts.some((p) => Number(p) > 255) || Number(bits) > 32
  ) {
    throw new Error(
      `${JSON.stringify(text)} isn't an IPv4 subnet, such as 203.0.113.0/24`,
    );
  }
  const n = Number(bits);
  const size = 2 ** (32 - n);
  const addr = parts.reduce((a, p) => a * 256 + Number(p), 0);
  const base = addr - (addr % size);
  const dotted = (a: number) =>
    [24, 16, 8, 0].map((s) => Math.floor(a / 2 ** s) % 256).join(".");
  if (base !== addr) {
    throw new Error(
      `${text.trim()} has host bits set: the network is ${dotted(base)}/${n}`,
    );
  }
  return `${dotted(addr)}/${n}`;
}

export const AccessRuleSchema = z.object({
  subnet: z.string().transform((s, ctx) => {
    try {
      return subnet(s);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }).describe("An IPv4 subnet; a bare address is a /32"),
  note: z.string().default("").transform((s) => s.trim().slice(0, NOTE_CHARS))
    .describe("What it's for"),
});
export type AccessRule = z.infer<typeof AccessRuleSchema>;

export const AccessRulesSchema = z.array(AccessRuleSchema).max(MAX_RULES)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    rules.forEach((r, i) => {
      if (seen.has(r.subnet)) {
        ctx.addIssue({
          code: "custom",
          message: `${r.subnet} is listed twice`,
          path: [i, "subnet"],
        });
      }
      seen.add(r.subnet);
    });
  });

export const LbAccessSchema = z.object({
  lb: LbName,
  rules: AccessRulesSchema.describe("Empty: nobody"),
});
export type LbAccess = z.infer<typeof LbAccessSchema>;

/**
 * One load balancer's entry settled: the given rules; else a copy of `from`'s
 * (a rename), when it has any; else its own as it is; else public. So a rerun
 * that names no rules never replaces a list someone narrowed.
 */
export function settleAccess(
  table: LbAccess[],
  lb: string,
  rules: AccessRule[] | null,
  from = "",
): LbAccess[] {
  const of = (n: string) => table.find((e) => e.lb === n)?.rules;
  const next = rules ?? (from ? of(from) : undefined) ?? of(lb) ??
    [{ subnet: ANYONE, note: "" }];
  return sorted([...table.filter((e) => e.lb !== lb), { lb, rules: next }]);
}

/** The table with a public entry for each of these that has none; the others are left as they are. */
export function initAccess(table: LbAccess[], lbs: string[]): LbAccess[] {
  const have = new Set(table.map((e) => e.lb));
  return sorted([
    ...table,
    ...[...new Set(lbs)].filter((n) => !have.has(n)).map((lb) => ({
      lb,
      rules: [{ subnet: ANYONE, note: "" }],
    })),
  ]);
}

const sorted = (t: LbAccess[]) =>
  t.sort((a, b) => a.lb < b.lb ? -1 : a.lb > b.lb ? 1 : 0);

/**
 * The load balancer a route belongs to: X for its own route lb-X, and for its
 * custom hostnames' routes, whose parent is lb-X. "" for any other route.
 * (nox works this out too, to tell whether an edge enforces the rules:
 * snapshot.LbOfRoute in its control/noxd. The two must agree.)
 */
export function lbOfRoute(r: Pick<GatewayRoute, "name" | "parent">): string {
  const n = [r.name, r.parent ?? ""].find((x) => x.startsWith("lb-"));
  return n ? n.slice(3) : "";
}

/** Whether the edges' tables still hold anything of a load balancer. */
export function published(
  lb: string,
  routes: GatewayRoute[],
  ports: EdgePort[],
): boolean {
  return routes.some((r) => lbOfRoute(r) === lb) ||
    ports.some((p) => p.lb === lb);
}

/**
 * What an edge is told for a load balancer: the subnets it allows, or null
 * when anyone may connect. Null leaves the field out, so the config of an edge
 * with only public load balancers is what it was before there were rules, and
 * an older nox-gateway still takes it.
 */
export function allowOf(table: LbAccess[], lb: string): string[] | null {
  const e = lb ? table.find((x) => x.lb === lb) : undefined;
  if (!e || e.rules.some((r) => r.subnet === ANYONE)) return null;
  return e.rules.map((r) => r.subnet);
}
