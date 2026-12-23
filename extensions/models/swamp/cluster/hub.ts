import { z } from "npm:zod@4";
import { type HubAccess, readHub } from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import type { Controller } from "./setup.ts";
import { requireApply } from "./state.ts";

// The cluster only reads the Hub, through serve's transport (live: the Hub's
// federation behavior): the member record and the token reservations. Serve
// itself has the join token minted and delivered, so no cluster code
// receives it.
export async function inventory(c: Controller, live?: HubAccess) {
  const read = async (
    op: "federation.member.get" | "federation.token.list",
  ) => {
    return await readHub(
      c.hub,
      c.hubName,
      op,
      c.member,
      AbortSignal.timeout(3000),
      live,
    );
  };
  const { now, member } = z.object({
    now: z.iso.datetime(),
    member: z.object({
      name: z.literal(c.member),
      memberId: id,
      role: z.literal("member"),
      removedAt: z.never().optional(),
    }).nullable(),
  }).parse(await read("federation.member.get"));
  requireApply(
    Math.abs(Date.now() - Date.parse(now)) <= 5000,
    "stale Hub inventory",
  );
  const { tokens } = z.object({
    tokens: z.array(
      z.object({
        memberName: z.string(),
        expiresAt: z.iso.datetime().optional(),
      }),
    ),
  }).parse(await read("federation.token.list"));
  return {
    member: member?.memberId ?? null,
    reservations: tokens.filter((t) => t.memberName === c.member),
  };
}

/** A member the Hub last heard from longer ago is not checking in. */
const STALE_MS = 90000;
/**
 * The Hub's view of the member for a drift report: unlike `inventory` it
 * judges nothing, and reads only when tokens end, never one.
 */
export async function checkIn(
  c: Controller,
  live: HubAccess | undefined,
  /** The serve's running instance, when it says so itself. */
  instance: string | null,
) {
  const read = (op: "federation.member.get" | "federation.token.list") =>
    readHub(c.hub, c.hubName, op, c.member, AbortSignal.timeout(3000), live);
  const { now, member } = z.object({
    now: z.iso.datetime(),
    member: z.object({
      memberId: id,
      status: z.string(),
      removedAt: z.string().nullish(),
      live: z.object({
        instances: z.array(z.object({
          instanceId: z.string(),
          lastSeenAt: z.iso.datetime(),
        })),
      }),
    }).nullable(),
  }).parse(await read("federation.member.get"));
  const { tokens } = z.object({
    tokens: z.array(z.object({
      memberName: z.string(),
      expiresAt: z.iso.datetime(),
    })),
  }).parse(await read("federation.token.list"));
  const there = member && !member.removedAt ? member : null;
  return {
    skewed: Math.abs(Date.now() - Date.parse(now)) > 5000,
    memberId: there?.memberId ?? null,
    fresh: there?.status === "online" &&
      there.live.instances.some((i) =>
        (!instance || i.instanceId === instance) &&
        Date.parse(now) - Date.parse(i.lastSeenAt) < STALE_MS
      ),
    /** When its unused join tokens end. */
    unused: tokens.filter((t) => t.memberName === c.member).map((t) =>
      new Date(t.expiresAt).toISOString()
    ),
  };
}
