/**
 * A cluster's public address on Nox: a load balancer with a name Nox
 * generates under one of its managed domains and a certificate for it. It
 * takes HTTPS from the internet and forwards plain HTTP to one VM.
 *
 * Nox gives a load balancer no id and no request key, so its name is the
 * claim: one per cluster, with a digest no person would type. A create whose
 * reply was lost is found again by that name, as a run or as what it made.
 */
import { z } from "npm:zod@4";
import {
  type ClusterIdentity,
  clusterIdentity,
  clusterName,
  type PublicAddress,
} from "../contract/contract.ts";
import { type Client, problem, READ_REFUSED, retryable } from "./client.ts";
import { credentialChecked } from "./reconcile.ts";
import { ProviderError, requireSafe } from "./state.ts";

const balancer = z.object({
  name: z.string(),
  network: z.string(),
  hostnames: z.array(z.string()),
  pools: z.array(z.object({ select: z.string(), port: z.int() })),
  vmState: z.string().nullish(),
  address: z.string().nullish(),
  state: z.object({
    serving: z.boolean().nullish(),
    reloadError: z.string().nullish(),
  }).nullish(),
});
type Balancer = z.infer<typeof balancer>;
const runs = z.array(z.object({
  id: z.uuid(),
  workflow: z.string(),
  status: z.string(),
  inputs: z.object({ name: z.unknown().optional() }).nullish(),
}));
const started = z.object({ runId: z.uuid() });
const ended = z.object({ status: z.string() });
/** What Nox says of a run that has not ended. */
export const OPEN = ["pending", "queued", "running", "suspended"];

/** What an address answers for: a VM of the cluster and a port on it. */
export interface Backend {
  network: string;
  project: string;
  /** The VM as it is called now. */
  vm: string;
  port: number;
}
export type Seen = Pick<
  PublicAddress,
  "state" | "hostname" | "source" | "diagnostic"
>;

/** The load balancer's name: Nox takes 30 characters at most. */
export async function balancerName(identity: ClusterIdentity) {
  const { environment, cluster } = clusterIdentity.parse(identity);
  const digest = (await clusterName(identity)).slice(-16);
  return (environment + "-" + cluster).slice(0, 13).replace(/-+$/, "") + "-" +
    digest;
}

async function find(client: Client, name: string, network: string) {
  const reply = await client.get("/lbs/" + name, "unknown_lb");
  if (reply.status === 404) return null;
  const lb = balancer.safeParse(reply.body);
  requireSafe(lb.success && lb.data.name === name, "invalid load balancer");
  requireSafe(lb.data.network === network, "load balancer on another network");
  return lb.data;
}

/** The newest change of the load balancer that Nox knows of. */
async function newest(client: Client, name: string) {
  const list = runs.safeParse(
    (await client.get("/runs?limit=50&q=" + name))
      .body,
  );
  requireSafe(list.success, "invalid Nox runs");
  return list.data.find((r) =>
    r.workflow.startsWith("lb-") && r.workflow !== "lb-metrics" &&
    r.inputs?.name === name
  );
}

function view(lb: Balancer): Seen {
  const hostname = lb.hostnames[0];
  if (!hostname) {
    return { state: "failed", diagnostic: "load balancer has no public name" };
  }
  const up = lb.vmState === "running" && lb.address && lb.state?.serving &&
    !lb.state.reloadError;
  return {
    state: up ? "running" : "pending",
    hostname,
    ...lb.address ? { source: lb.address } : {},
    ...up ? {} : { diagnostic: "load balancer is not serving yet" },
  };
}

/** Wait for a run once, then say what Nox shows. */
async function settle(
  client: Client,
  name: string,
  network: string,
  runId: string,
  done: (lb: Balancer | null) => boolean,
): Promise<Seen> {
  const run = ended.safeParse((await client.operation(runId)).body);
  requireSafe(run.success, "invalid load balancer operation");
  if (OPEN.includes(run.data.status)) return { state: "pending" };
  if (run.data.status !== "succeeded") {
    return { state: "failed", diagnostic: "load balancer change failed" };
  }
  // Nox shows what a run did a moment after it ended.
  for (let read = 0; read < 5; read++) {
    const lb = await find(client, name, network);
    if (done(lb)) return lb ? view(lb) : { state: "absent" };
    await client.pause(read);
  }
  return { state: "pending" };
}

const answers = (lb: Balancer, to: Backend) =>
  lb.pools.length === 1 && lb.pools[0].select === "vm:" + to.vm &&
  lb.pools[0].port === to.port;

/** Make the address, or point the one there at `to`. Asked again, goes on. */
export async function ensureAddress(
  client: Client,
  name: string,
  to: Backend,
): Promise<Seen> {
  const done = (lb: Balancer | null) => lb !== null && answers(lb, to);
  const last = await newest(client, name);
  if (last && OPEN.includes(last.status)) {
    // Another change may be the open one: the next call looks again.
    return await settle(client, name, to.network, last.id, done);
  }
  const lb = await find(client, name, to.network);
  if (lb && answers(lb, to)) return view(lb);
  // Only a new one needs a domain: the name of the one there stays.
  const domain = lb ? null : await namingDomain(client);
  requireSafe(lb || domain, "this Nox has no domain for public addresses");
  const pools = [{
    name: "serve",
    select: "vm:" + to.vm,
    port: to.port,
    healthCheck: "tcp",
  }];
  const reply = credentialChecked(
    await (lb ? client.send("PUT", "/lbs/" + name, { pools }) : client.send(
      "POST",
      "/lbs",
      {
        name,
        network: to.network,
        project: to.project,
        domain,
        pools,
      },
    )),
  );
  // Lost, busy or taken a moment ago: the next call finds what came of it.
  if (
    !reply || retryable(reply) || reply.status === 409 || reply.status >= 500
  ) return { state: "pending" };
  const run = started.safeParse(reply.body);
  requireSafe(run.success, "public address refused");
  return await settle(client, name, to.network, run.data.runId, done);
}

/** What there is. Reads only. */
export async function inspectAddress(
  client: Client,
  name: string,
  network: string,
): Promise<Seen> {
  const last = await newest(client, name);
  const lb = await find(client, name, network);
  if (last && OPEN.includes(last.status)) {
    return { ...lb ? view(lb) : {}, state: "pending" };
  }
  if (lb) return view(lb);
  return last && last.workflow === "lb-create" && last.status === "failed"
    ? { state: "failed", diagnostic: "load balancer change failed" }
    : { state: "absent" };
}

/** Take the address away. Asked again, goes on. */
export async function deleteAddress(
  client: Client,
  name: string,
  network: string,
): Promise<Seen> {
  const last = await newest(client, name);
  if (last && OPEN.includes(last.status)) {
    // A create still under way would leave an address nobody knows of.
    const run = ended.safeParse((await client.operation(last.id)).body);
    requireSafe(run.success, "invalid load balancer operation");
    if (OPEN.includes(run.data.status)) return { state: "pending" };
  }
  if (!await find(client, name, network)) {
    // Made a moment ago and not shown yet: not absent.
    const made = last && OPEN.includes(last.status) &&
      last.workflow === "lb-create";
    return { state: made ? "pending" : "absent" };
  }
  const reply = credentialChecked(
    await client.send("DELETE", "/lbs/" + name, undefined, {
      "X-Nox-Confirm": name,
    }),
  );
  if (reply?.status === 404 && problem(reply) === "unknown_lb") {
    return { state: "absent" };
  }
  if (
    !reply || retryable(reply) || reply.status === 409 || reply.status >= 500
  ) return { state: "pending" };
  const run = started.safeParse(reply.body);
  requireSafe(run.success, "load balancer delete refused");
  return await settle(
    client,
    name,
    network,
    run.data.runId,
    (lb) => lb === null,
  );
}

const domains = z.array(z.object({
  name: z.string(),
  generatedNames: z.boolean().nullish(),
  default: z.boolean().nullish(),
}));

/**
 * The managed domain Nox generates names under: its default one, or else the
 * first that does. Null when it has none, or is too old to say: such a Nox
 * offers no public addresses, and everything else goes on.
 */
export async function namingDomain(client: Client): Promise<string | null> {
  const reply = await client.get("/domains").catch((e) => {
    if (e instanceof ProviderError && e.message === READ_REFUSED) return null;
    throw e;
  });
  const list = domains.safeParse(reply?.body);
  if (!list.success) return null;
  const able = list.data.filter((d) => d.generatedNames === true);
  return (able.find((d) => d.default === true) ?? able[0])?.name ?? null;
}
