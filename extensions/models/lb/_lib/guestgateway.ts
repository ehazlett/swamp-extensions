/**
 * nox-gateway running inside a load balancer's VM, as its nox-agent reports
 * it: `status` records it, and `@ehazlett/lb/watch` reads it to tell which load
 * balancers' records are out of date.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { agentRequest } from "../../_lib/host/noxagent.ts";

/** What `nox-gateway status` says in an LB VM (the parts recorded). */
export const LbGatewayStatusSchema = z.object({
  version: z.string(),
  role: z.string(),
  config: z.string(),
  loadedAt: z.string(),
  reloadError: z.string().optional(),
  pools: z.array(z.object({
    name: z.string(),
    total: z.number(),
    backends: z.array(z.object({
      address: z.string(),
      healthy: z.boolean(),
      active: z.number(),
      total: z.number(),
      lastError: z.string().optional(),
      lastErrorAt: z.string().optional(),
      checkedAt: z.string().optional(),
    })),
  })),
  listeners: z.array(z.object({
    name: z.string(),
    protocol: z.string(),
    listen: z.string(),
    pool: z.string(),
    active: z.number(),
    total: z.number(),
    bytesIn: z.number(),
    bytesOut: z.number(),
    error: z.string().optional(),
  })).optional(),
}).passthrough();
export type LbGatewayStatus = z.infer<typeof LbGatewayStatusSchema>;

/** The LB VM's nox-gateway status over its nox-agent (null: no answer, or one this can't read). */
export async function gatewayStatus(
  socket: string,
): Promise<LbGatewayStatus | null> {
  const r = await agentRequest(
    socket,
    { op: "gateway", kind: "status" },
    10_000,
  ).catch(() => null);
  if (!r?.ok || !r.output) return null;
  try {
    const s = LbGatewayStatusSchema.safeParse(JSON.parse(r.output));
    return s.success ? s.data : null;
  } catch {
    return null;
  }
}
