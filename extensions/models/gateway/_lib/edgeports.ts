/**
 * The edges' published ports: TCP and UDP ports every edge relays to a
 * listener (a load balancer's) with PROXY v2, and the listener spec they are
 * derived from. The gateway owns the port table; a load balancer asks for its
 * ports by name.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** LB names become VM names (lb-<name>) and edge route names. */
export const LbName = z.string().regex(
  /^[a-z][a-z0-9-]{0,29}$/,
  "1-30 lowercase letters, digits and dashes, starting with a letter",
);
/** Listener and pool names. */
export const Name = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  "lowercase letters, digits and dashes",
);

/** The edges' published port pool (TCP and UDP). */
export const PUBLIC_PORTS = { min: 28000, max: 32678 };

export const ListenerSpecSchema = z.object({
  name: Name,
  protocol: z.enum(["tcp", "udp"]),
  port: z.number().int().min(1).max(65535).describe(
    "The port on the LB (VMs on the network reach it at lb-<name>:<port>)",
  ),
  pool: Name,
  publish: z.boolean().default(false).describe(
    "Also reachable through the edges, on publicPort",
  ),
  publicPort: z.number().int().min(PUBLIC_PORTS.min).max(PUBLIC_PORTS.max)
    .nullish().describe(
      "The edges' port for it (the caller picks one and keeps it)",
    ),
  proxyProtocol: z.boolean().default(false).describe(
    "Send backends a PROXY v2 header with the client's address (they must parse it)",
  ),
  idleSeconds: z.number().int().min(1).max(86400).nullish().describe(
    "udp: a flow ends after this long without a datagram (default 30)",
  ),
});
export type ListenerSpec = z.infer<typeof ListenerSpecSchema>;

export const EdgePortSchema = z.object({
  name: z.string().regex(/^(tcp|udp)-\d{5}$/),
  lb: LbName,
  listener: Name,
  protocol: z.enum(["tcp", "udp"]),
  port: z.number().int().min(PUBLIC_PORTS.min).max(PUBLIC_PORTS.max),
  upstream: z.string().regex(/^[0-9.]+:\d{1,5}$/),
  idleSeconds: z.number().int().min(1).max(86400).nullish(),
});
export type EdgePort = z.infer<typeof EdgePortSchema>;

/**
 * The edges' published ports for an LB at `address`: one per published
 * listener, named <protocol>-<publicPort> (stable when the LB is renamed),
 * relayed to the listener with PROXY v2.
 */
export function publishedPorts(
  spec: { name: string; listeners: ListenerSpec[] },
  address: string,
): EdgePort[] {
  return spec.listeners.filter((l) => l.publish && l.publicPort != null).map((
    l,
  ) => ({
    name: `${l.protocol}-${l.publicPort}`,
    lb: spec.name,
    listener: l.name,
    protocol: l.protocol,
    port: l.publicPort!,
    upstream: `${address}:${l.port}`,
    ...(l.protocol === "udp" && l.idleSeconds
      ? { idleSeconds: l.idleSeconds }
      : {}),
  })).sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}
