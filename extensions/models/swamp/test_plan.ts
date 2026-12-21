/**
 * What the swamp package tests run, and how (swamp-extens-51). Test-only:
 * no package ships this file.
 *
 * - `SWAMP_TESTS=fast` (`deno task test:swamp`, the dev loop): every unit
 *   test, and of each sandboxed suite only its smoke set. Unset or `full`
 *   (`deno task test:swamp:full`): everything.
 * - A suite's scenario filter (CLUSTER_SCENARIOS, ACCEPTANCE_SCENARIOS,
 *   SERVE_SCENARIOS, HUB_SCENARIOS) picks its scenarios in either mode.
 * - A switch (SERVE_MEMBER, WORKER_SANDBOX, ACCEPTANCE_LIVE, HUB_SERVE) set
 *   to `0` or `1` turns its checks off or on in either mode.
 * - `SWAMP_TEST_SHARDS` (default 3): the sandboxes each rig's scenarios are
 *   spread over, by recorded cost. 1 is one sandbox per rig.
 * - `SWAMP_TEST_SANDBOXES` (default: the CPU count): the sandboxes that run
 *   at once, over every test file of the run (file locks in
 *   ~/.cache/swamp-test-slots).
 *
 * docs/swamp-test-speed.md has the profile these numbers come from.
 */
import { sandbox } from "../provider/contract/ssh_harness.ts";

export type Mode = "fast" | "full";

export function mode(): Mode {
  const value = Deno.env.get("SWAMP_TESTS") ?? "full";
  if (value !== "fast" && value !== "full") {
    throw new Error("SWAMP_TESTS is fast or full, not " + value);
  }
  return value;
}

/**
 * Whether a switch is on: `1` or `0` when set, otherwise on in a full run
 * and off in a fast one.
 */
export function enabled(name: string): boolean {
  const value = Deno.env.get(name);
  if (value === "0") return false;
  if (value === "1") return true;
  if (value !== undefined && value !== "") {
    throw new Error(name + " is 0 or 1, not " + value);
  }
  return mode() === "full";
}

/** The names a scenario filter gives, or null when it is unset. */
export function filter(name: string): string[] | null {
  const list = Deno.env.get(name)?.split(",").map((s) => s.trim()).filter(
    Boolean,
  );
  return list?.length ? list : null;
}

/**
 * The scenarios to run: those the filter names (with or without their
 * "<rig>: " prefix), else the smoke set in a fast run, else all.
 */
export function select(
  all: readonly string[],
  filterName: string,
  smoke: readonly string[],
): string[] {
  const only = filter(filterName);
  const bare = (name: string) => name.replace(/^\w+: /, "");
  if (only) {
    return all.filter((name) =>
      only.includes(name) || only.includes(bare(name))
    );
  }
  if (mode() === "fast") {
    for (const name of smoke) {
      if (!all.includes(name)) throw new Error("not a scenario: " + name);
    }
    return all.filter((name) => smoke.includes(name));
  }
  return [...all];
}

export function shardCount(): number {
  const value = Deno.env.get("SWAMP_TEST_SHARDS");
  if (!value) return 3;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("SWAMP_TEST_SHARDS is a whole number from 1");
  }
  return n;
}

/**
 * Seconds each scenario took in the profile on e2e-host-02 (the slower
 * of the rigs, without the "<rig>: " prefix). Only the order matters:
 * shards are filled longest first. A scenario not listed counts as 60.
 */
export const cost: Record<string, number> = {
  // cluster/scenarios.ts (controller)
  "standalone plan is read only and stale inputs cannot apply": 11,
  "operation saved before polling and one enrollment on repeat": 126,
  "claim exclusion, stale generation for same run and stale release": 5,
  "create failed stops the member and never creates twice": 8,
  "create missing stops the member and never creates twice": 9,
  "create cancelled stops the member and never creates twice": 18,
  "create with a lost reply recovers the machine and never creates twice": 86,
  "Hub outage before creation and after interrupted join": 142,
  "late check-in delay prevents smoke submission": 71,
  "Hub outage after submission preserves the pending smoke run": 74,
  "collision and tampered payloads stop before dispatch": 16,
  "refuse unknown initialization, corrupt or missing journals": 18,
  "independent measurement mismatch and validation refusal": 114,
  "operator recovery releases only the reconciled generation and preserves the machine":
    86,
  "SSH readiness timeout keeps the known machine and never starts bootstrap":
    85,
  "a login user that cannot own the serve refuses before initialization": 25,
  "edited and duplicate operator input fail closed": 3,
  "an unknown provider behavior is refused before any write": 3,
  "worker pools: a failed worker method blocks the apply and the next resumes it without minting again":
    225,
  "worker pools: a standalone member gains pools and remote-only in place": 222,
  // Estimates until profiled (swamp-extens-61).
  "destroy: a reviewed plan removes only owned machines and revokes the member and worker tokens; a repeat changes nothing":
    300,
  "destroy: refused while an apply holds the claim": 150,
  // cluster/acceptance.ts (offline rigs)
  "plan on an empty environment": 43,
  "first apply": 149,
  "repeat apply": 209,
  "lost create response": 202,
  "interrupted bootstrap": 164,
  "unowned machine with the same name": 289,
  "Hub unavailable": 311,
  "credential handling": 256,
  "plan with worker pools": 27,
  "first apply with worker pools": 233,
  "repeat apply reuses every worker": 418,
  "step placed on the wrong pool": 222,
  "credential handling with worker tokens": 427,
  // serve/scenarios.ts and serve/deliver_scenarios.ts (serve simulation)
  "first apply, repeat and guarded member capability": 39,
  "remote-only switched in place with a listener and a placed smoke": 75,
  "reopen after lost acknowledgement of each guest effect": 449,
  "accepted exchange with lost reply reuses native join on restart": 33,
  "ADV-1-2 Hub visibility before local success preserves the token": 38,
  "ADV-1-1 a remote file with the wrong owner or mode blocks use": 107,
  "pending before, during and after enrollment": 47,
  "uncertain issuance without a file cannot remint": 32,
  "expired stage, refused link and collisions fail closed": 58,
  "reject stale, historical or inconsistent identity and runtime": 176,
  "claim lost between writes, checkpoint binding and input validation": 5,
  "concurrent controllers cannot interleave effects": 27,
  "reject wrong artifacts, guest architecture, grants and client": 53,
  "reject failed copies, exec failures and a wrong or unpinned host key": 40,
  "absolute deadline includes a stalled command": 3,
  "fresh inspect and final claim check on each dispatch": 29,
  "behavior writes a sanitized observation only under composition": 40,
  "guest digest, extraction and version failures never activate": 12,
  "a Hub read consuming the entire deadline still leaves enrollment pending": 3,
  "runtime-only credential source failure is never forwarded": 4,
  "refuse unexpected origin, peer or grant on retry": 45,
  "deliver a vault value into a 0600 file in the owner's 0700 directory": 10,
  "deliver the output of a command on the Hub": 11,
  "deliver the output of a command on another member over SSH": 11,
  "replace a file atomically and leave nothing beside it": 6,
  "refuse a symlink, a wide mode and a foreign owner": 16,
  "refuse a wrong host key before any byte is sent": 17,
  "a digest mismatch replaces nothing": 5,
  "a deadline ends a stalled source and a stalled delivery": 15,
  "a failing source command delivers nothing": 36,
  "ssh is given no secret, no key and no ssh_config": 6,
};

/** The live rows' own costs (cluster/live_acceptance.ts). */
export const liveCost: Record<string, number> = {
  "plan on an empty environment": 37,
  "first apply": 312,
  "repeat apply": 471,
  "lost create response": 344,
  "interrupted bootstrap": 594,
  "unowned machine with the same name": 397,
  "Hub unavailable": 535,
  "credential handling": 674,
  "first apply with worker pools": 820,
  "repeat apply reuses every worker": 1367,
};

/**
 * Spread names over at most `n` shards, longest first onto the lightest
 * shard. Each shard keeps the names' given order.
 */
export function shard(
  names: readonly string[],
  n: number,
  costs: Record<string, number> = cost,
): string[][] {
  const of = (name: string) => costs[name.replace(/^\w+: /, "")] ?? 60;
  const shards = Array.from(
    { length: Math.min(n, names.length) },
    () => ({ total: 0, names: [] as string[] }),
  );
  for (const name of [...names].sort((a, b) => of(b) - of(a))) {
    const lightest = shards.reduce((a, b) => b.total < a.total ? b : a);
    lightest.total += of(name);
    lightest.names.push(name);
  }
  return shards.map((s) => names.filter((name) => s.names.includes(name)));
}

function slotLimit(): number {
  const value = Deno.env.get("SWAMP_TEST_SANDBOXES");
  if (!value) return navigator.hardwareConcurrency || 4;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("SWAMP_TEST_SANDBOXES is a whole number from 1");
  }
  return n;
}

/**
 * Hold one of the run's sandbox slots: an exclusive lock on a file in
 * ~/.cache/swamp-test-slots, shared by every test file of the run (and any
 * other run of the same user). The lock goes when the process does.
 */
async function slot(): Promise<Deno.FsFile> {
  const dir = (Deno.env.get("XDG_CACHE_HOME") ??
    Deno.env.get("HOME") + "/.cache") + "/swamp-test-slots";
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const limit = slotLimit();
  for (;;) {
    for (let i = 0; i < limit; i++) {
      const file = await Deno.open(dir + "/" + i, {
        create: true,
        write: true,
      });
      if (await file.tryLock(true)) return file;
      file.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** One sandbox run, once a slot is free. */
export async function inSlot(script: string | URL, args: string[]) {
  const held = await slot();
  try {
    return await sandbox(script, args);
  } finally {
    await held.unlock().catch(() => {});
    held.close();
  }
}

/**
 * Run a check script once per group of arguments, side by side within the
 * slot limit, and gather the JSON lines they print.
 */
export async function runGroups<L>(
  script: string | URL,
  groups: string[][],
) {
  const results = await Promise.all(
    groups.map((group) => inSlot(script, group)),
  );
  const lines: L[] = [];
  for (const text of results.flatMap((r) => r.stdout.split("\n"))) {
    try {
      lines.push(JSON.parse(text));
    } catch { /* not a result line */ }
  }
  return {
    code: Math.max(0, ...results.map((r) => r.code)),
    stdout: results.map((r) => r.stdout.trim()).join("\n"),
    stderr: results.map((r) => r.stderr.trim()).join("\n"),
    lines,
    sandboxes: groups.length,
  };
}
