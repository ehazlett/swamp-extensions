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
