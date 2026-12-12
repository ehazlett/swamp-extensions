/**
 * Whether a load balancer's state record is out of date: what its gateway
 * reports now (serving its config, reload error, version, each backend's
 * health, listener errors) against what the record says, never counters
 * that change on every look. `@ehazlett/lb/watch` lists an LB only when its
 * `status` would record something new.
 *
 * @module
 */
import type { LbGatewayStatus } from "./guestgateway.ts";

/** A load balancer's state record, as much of it as the check reads. */
export interface LbStateLike {
  name: string;
  vm: string;
  configHash: string;
  serving: boolean;
  reloadError: string | null;
  gatewayVersion: string | null;
  pools: {
    name: string;
    backends: { address: string; healthy: boolean | null }[];
  }[];
  listeners?: { name: string; error: string | null }[];
}

/** The fields of an LB's state that status refreshes, as `record` derives them from the gateway's report. */
function lbView(rec: LbStateLike, st: LbGatewayStatus | null | "recorded") {
  if (st === "recorded") {
    return {
      serving: rec.serving,
      reloadError: rec.reloadError ?? null,
      version: rec.gatewayVersion ?? null,
      pools: rec.pools.map((p) => p.backends.map((b) => b.healthy ?? null)),
      listeners: (rec.listeners ?? []).map((l) => l.error ?? null),
    };
  }
  return {
    serving: st?.config === rec.configHash,
    reloadError: st?.reloadError ?? null,
    version: st?.version ?? null,
    pools: rec.pools.map((p) => {
      const live = st?.pools.find((x) => x.name === p.name);
      return p.backends.map((b) =>
        live?.backends.find((x) => x.address === b.address)?.healthy ?? null
      );
    }),
    listeners: (rec.listeners ?? []).map((l) =>
      st?.listeners?.find((x) => x.name === l.name)?.error ?? null
    ),
  };
}

/** Does the gateway report something the LB's record doesn't say (health, serving, errors, version)? */
export function lbStatusChanged(
  rec: LbStateLike,
  st: LbGatewayStatus | null,
): boolean {
  return JSON.stringify(lbView(rec, "recorded")) !==
    JSON.stringify(lbView(rec, st));
}
