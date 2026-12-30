/**
 * Deleting a machine of the cluster, for a destroy and a scale. One place
 * deletes, so one place holds what never may be deleted: the machine the
 * Hub's workflow runs on. That is checked against the machine itself and what
 * the Hub's own system says of it, never against the journal alone, and again
 * right before every delete.
 */
import type {
  Machine,
  MachineIdentity,
  OperationHandle,
  SshTarget,
} from "../../provider/contract/contract.ts";
import { digest } from "../serve/state.ts";
import { type Context, diagnostic, type Provider, say } from "./provider.ts";
import type { Controller } from "./setup.ts";
import { operationWaits, Refusal, requireApply } from "./state.ts";
import { measureMachine } from "./workers.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a refusal says of the Hub's own machine. */
export const HUB_MACHINE = "it is the machine this Hub runs on";

/** The machine this method runs on, as its own system describes it. */
export interface HubMachine {
  /** As `measureMachine` reads another's: machine id and boot id. */
  digest: string;
  addresses: Set<string>;
  hostKeys: Set<string>;
}
const loopback = (a: string) =>
  /^127\.|^::1$|^localhost$|^\[::1\]$/.test(a.toLowerCase());

/** The local addresses in /proc/net/fib_trie and /proc/net/if_inet6. */
export function localAddresses(trie: string, inet6: string): string[] {
  const found = new Set<string>();
  let last = "";
  for (const line of trie.split("\n")) {
    const at = /\|--\s+(\d+\.\d+\.\d+\.\d+)/.exec(line);
    if (at) last = at[1];
    else if (/\/32 host LOCAL/.test(line) && last) found.add(last);
  }
  for (const line of inet6.split("\n")) {
    const hex = /^([0-9a-f]{32})\s/.exec(line)?.[1];
    if (hex) {
      found.add(
        new URL("http://[" + hex.match(/.{4}/g)!.join(":") + "]").hostname
          .slice(1, -1),
      );
    }
  }
  return [...found].filter((a) => !loopback(a));
}

async function cat(...paths: string[]) {
  // Deno restricts direct procfs reads. A fixed argv with no shell.
  const out = await new Deno.Command("cat", {
    args: ["--", ...paths],
    stdin: "null",
    stderr: "null",
  }).output();
  return { ok: out.success, text: new TextDecoder().decode(out.stdout) };
}

/** Read what this machine is. Without it nothing is planned or deleted. */
export async function hubMachine(c: Controller): Promise<HubMachine> {
  const who = await cat("/etc/machine-id", "/proc/sys/kernel/random/boot_id");
  const m = /^([0-9a-f]{32})\n([0-9a-f-]{36})\n?$/.exec(who.text);
  requireApply(
    who.ok && m && !/^0+$/.test(m[1]),
    "the Hub's own machine cannot be told: its machine id is not readable",
  );
  const [trie, inet6] = await Promise.all([
    cat("/proc/net/fib_trie"),
    cat("/proc/net/if_inet6"),
  ]);
  const addresses = new Set(localAddresses(trie.text, inet6.text));
  const origin = new URL(c.hub).hostname.replace(/^\[|\]$/g, "");
  if (!loopback(origin)) addresses.add(origin);
  const hostKeys = new Set<string>();
  for (const kind of ["ed25519", "ecdsa", "rsa"]) {
    const key = await Deno.readTextFile(
      "/etc/ssh/ssh_host_" + kind + "_key.pub",
    ).catch(() => "");
    if (key) hostKeys.add(key.trim().split(/\s+/).slice(0, 2).join(" "));
  }
  return {
    digest: await digest(new TextEncoder().encode(m[1] + "\n" + m[2])),
    addresses,
    hostKeys,
  };
}

/**
 * Whether a machine is the one the Hub runs on, and whether it answers over
 * SSH. A machine that answers says itself which it is. One that does not is
 * held to its addresses and its host key, the provider's and the journal's.
 */
export async function lookAt(
  hub: HubMachine,
  context: Context,
  m: Machine,
  saved: SshTarget | null,
  measure = measureMachine,
): Promise<{ hub: boolean; answers: boolean }> {
  const measured = m.state === "running" && m.ssh
    ? await measure(context, m.ssh).catch(() => null)
    : null;
  // Another machine that shares an address (each has its own container
  // bridge, say) or a host key is another machine.
  if (measured) return { hub: measured === hub.digest, answers: true };
  const own = m.addresses.some((a) => hub.addresses.has(a)) ||
    [m.ssh, saved].some((t) =>
      t && (hub.addresses.has(t.address) || hub.hostKeys.has(t.hostKey))
    );
  return { hub: own, answers: false };
}

export interface Doomed {
  identity: MachineIdentity;
  /** The target in the journal. */
  target: SshTarget | null;
  /** Whether what the provider has now is what the journal binds. */
  mine: (m: Machine) => Promise<boolean>;
  /** Saves the provider's operation in the journal before its first poll. */
  keep: (op: OperationHandle) => Promise<void>;
}

/**
 * Whether this machine may be deleted now: throws why it may not. Says
 * whether it answers over SSH.
 */
export async function mayDelete(
  c: Controller,
  context: Context,
  p: Provider,
  d: Doomed,
): Promise<{ answers: boolean }> {
  const m = await p.inspectMachine(d.identity);
  if (m.state === "absent") return { answers: false };
  requireApply(
    await d.mine(m),
    "the provider's machine is not the one this cluster binds: plan again",
  );
  const seen = await lookAt(await hubMachine(c), context, m, d.target);
  requireApply(!seen.hub, "refused: " + HUB_MACHINE);
  return seen;
}

/**
 * Delete one machine and wait a little for it to go: `removed`, or `pending`
 * when the provider took the delete and it is not over, or its answer did not
 * come in time. Only a delete the provider refused, or says failed, throws.
 */
export async function deleteOne(
  c: Controller,
  context: Context,
  p: Provider,
  d: Doomed,
): Promise<"removed" | "pending"> {
  await mayDelete(c, context, p, d);
  let m: Machine;
  try {
    m = await p.deleteMachine(d.identity);
  } catch (error) {
    // An answer that was lost or late: the provider says how far it is.
    const now = await p.inspectMachine(d.identity).catch(() => null);
    if (!now) throw error;
    const taken = now.state === "absent" || now.operation?.kind === "delete" ||
      now.state === "pending" && !now.operation;
    if (!taken) throw error;
    m = now;
  }
  if (m.state === "absent") return "removed";
  const op = m.operation;
  if (op?.kind !== "delete") return "pending";
  await d.keep(op);
  say(context, "Waiting for the provider to delete {name}", { name: m.name });
  for (const wait of operationWaits(c.live).slice(0, 4)) {
    await sleep(wait);
    const o = await p.inspectOperation(op).catch(() => null);
    // It has the delete, and did not say in time how far it is.
    if (!o) break;
    if (o.status === "failed") {
      throw new Refusal(
        "provider delete failed: " + diagnostic(o.diagnostic ?? ""),
      );
    }
    if (o.status === "succeeded") break;
  }
  const last = await p.inspectMachine(d.identity).catch(() => null);
  return last?.state === "absent" ? "removed" : "pending";
}
