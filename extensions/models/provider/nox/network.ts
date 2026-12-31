/**
 * A cluster's rules on the Nox network. Nox networks let nothing through that
 * no rule allows. Besides a network's own list, which people edit, Nox keeps
 * rule sets by owner: a write replaces one owner's set and touches neither the
 * own list nor another owner's.
 */
import { z } from "npm:zod@4";
import { type Client, problem, type Reply, retryable } from "./client.ts";
import { OPEN } from "./address.ts";
import { credentialChecked, located } from "./reconcile.ts";
import { ProviderError, requireSafe, type Session } from "./state.ts";

const rule = z.object({ from: z.string(), to: z.string(), ports: z.string() });
export type Rule = z.infer<typeof rule>;
const network = z.object({
  name: z.string(),
  owned: z.array(z.object({ owner: z.string(), rules: z.array(rule) }))
    .default([]),
});
const started = z.object({ runId: z.uuid() });
const ended = z.object({ status: z.string() });

/** How often a run of the rule change may fail before it is an answer. */
const FAILURES = 3;

/**
 * The name a machine's VM has now: rules name VMs, and Nox moves them along
 * when it renames one. A VM not made yet, or gone, has its machine's name.
 */
export async function currentName(client: Client, s: Session) {
  if (s.state.status !== "bound") return s.config.name;
  return (await located(client, s.state.machineId))?.name ?? s.config.name;
}

/**
 * Whether Nox has exactly these rules for the owner. They only let things
 * through, so their order says nothing.
 */
export async function hasOwnedRules(
  client: Client,
  name: string,
  owner: string,
  rules: Rule[],
): Promise<boolean> {
  const path = "/networks/" + encodeURIComponent(name);
  const reply = await client.get(path, "unknown_network");
  if (reply.status === 404) {
    // No network, no rules: there is nothing to remove.
    requireSafe(!rules.length, "network unavailable");
    return true;
  }
  const net = network.safeParse(reply.body);
  requireSafe(net.success && net.data.name === name, "invalid network");
  const set = net.data.owned.find((o) => o.owner === owner)?.rules ?? [];
  const lines = (all: Rule[]) =>
    all.map((r) => [r.from, r.to, r.ports].join(" ")).toSorted().join("\n");
  return lines(set) === lines(rules);
}

/**
 * Make `owner`'s set on a network exactly `rules`, and say whether that took a
 * write. The write is a whole replacement, so it is sent again after a lost
 * reply without adding anything. Returns once Nox shows the set.
 */
export async function setOwnedRules(
  client: Client,
  name: string,
  owner: string,
  rules: Rule[],
): Promise<boolean> {
  const path = "/networks/" + encodeURIComponent(name);
  const there = () => hasOwnedRules(client, name, owner, rules);
  if (await there()) return false;
  let failures = 0;
  for (let attempt = 0;; attempt++) {
    const reply: Reply | null = credentialChecked(
      await client.send("PUT", path + "/rules/" + owner, { rules }),
    );
    const code = problem(reply);
    // Nox without the route: its networks may have owned sets, but the API
    // cannot write them.
    requireSafe(
      !(reply?.status === 404 && code === "not_found"),
      "this Nox cannot set a cluster's network rules: update Nox",
    );
    const run = started.safeParse(reply?.body);
    if (reply?.status === 504 && run.success) {
      // Still at it: wait for the run, then look.
      let status: string;
      do {
        const seen = ended.safeParse(
          (await client.operation(run.data.runId)).body,
        );
        requireSafe(seen.success, "invalid network rules operation");
        status = seen.data.status;
        if (status !== "succeeded") await client.pause(attempt);
      } while (OPEN.includes(status));
      if (status !== "succeeded") failures++;
    } else if (reply?.status === 502 && code === "swamp_error") {
      failures++;
    } else if (reply && reply.status !== 200 && !retryable(reply)) {
      requireSafe(reply.status >= 500, "network rules refused");
    }
    if (failures >= FAILURES) throw new ProviderError("network rules failed");
    // Nox may show what it just stored a moment later.
    const reads = reply?.status === 200 ? 5 : 1;
    for (let read = 0; read < reads; read++) {
      if (await there()) return true;
      await client.pause(attempt + read);
    }
  }
}
