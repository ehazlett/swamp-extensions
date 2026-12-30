/**
 * What the swamp package tests run, and how (swamp-extens-51). Test-only:
 * no package ships this file.
 *
 * - `SWAMP_TESTS=fast` (`deno task test:swamp`, the dev loop): every unit
 *   test, and of each sandboxed suite only its smoke set. Unset or `full`
 *   (`deno task test:swamp:full`): everything.
 * - A suite's scenario filter (CLUSTER_SCENARIOS, ACCEPTANCE_SCENARIOS,
 *   SERVE_SCENARIOS, HUB_SCENARIOS, ENVIRONMENT_SCENARIOS) picks its
 *   scenarios in either mode.
 * - A switch (SERVE_MEMBER, WORKER_SANDBOX, ACCEPTANCE_LIVE, HUB_SERVE) set
 *   to `0` or `1` turns its checks off or on in either mode.
 * - `SWAMP_TEST_SHARDS` (default 4): the sandboxes each rig's scenarios are
 *   spread over, by recorded cost. 1 is one sandbox per rig.
 * - `SWAMP_TEST_SANDBOXES` (default: one and a half times the CPU count): the sandboxes that run
 *   at once, over every test file of the run (file locks in
 *   ~/.cache/swamp-test-slots).
 * - `SWAMP_TEST_PART=2/3`: this run is the second of three that share the
 *   suite, on hosts of their own (scripts/swamp-test-hosts.sh). Every
 *   sandboxed check is in exactly one part, dealt by recorded cost; the unit
 *   tests, which take seconds, run in every part.
 * - `SWAMP_TEST_TIMES=<file>`: append a JSON line with the seconds of every
 *   scenario and sandbox to this file, to keep the costs below current.
 */
import { sandbox } from "../provider/contract/ssh_harness.ts";

/**
 * Whether the tests that need Linux run here: the sandboxes (bubblewrap), and
 * the scripts for a member or the Hub, which use GNU `stat`, `sha256sum` and
 * util-linux `script`. Elsewhere they are skipped. On Linux nothing is: a host
 * that lacks one of these tools fails its tests, and so says what it lacks.
 */
export const linux = Deno.build.os === "linux";
/** Of those, the ones that measure this host as a member: x86-64 only. */
export const memberHost = linux && Deno.build.arch === "x86_64";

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

/** Which part of a run spread over hosts this is, or null for all of it. */
export function part(): { index: number; of: number } | null {
  const value = Deno.env.get("SWAMP_TEST_PART");
  if (!value) return null;
  const m = /^([1-9]\d?)\/([1-9]\d?)$/.exec(value);
  if (!m || Number(m[1]) > Number(m[2])) {
    throw new Error("SWAMP_TEST_PART is <part>/<parts>, not " + value);
  }
  return { index: Number(m[1]) - 1, of: Number(m[2]) };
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

/** The suites whose scenarios are dealt one by one. */
export type Suite =
  | "controller"
  | "acceptance"
  | "serve"
  | "live"
  | "environment";

/** Every sandboxed check of a full run and its cost, as "<suite>/<name>". */
export function units(): Record<string, number> {
  const all: Record<string, number> = {};
  for (const rig of ["nox: ", "ssh: "]) {
    for (const suite of ["controller", "acceptance"] as const) {
      for (const [name, seconds] of Object.entries(costs[suite])) {
        all[suite + "/" + rig + name] = seconds;
      }
    }
  }
  for (const [name, seconds] of Object.entries(costs.serve)) {
    all["serve/" + name] = seconds;
  }
  for (const [name, seconds] of Object.entries(costs.live)) {
    all["live/live: " + name] = seconds;
  }
  for (const [name, seconds] of Object.entries(costs.environment)) {
    all["environment/" + name] = seconds;
  }
  for (const [name, seconds] of Object.entries(wholeCost)) {
    all["whole/" + name] = seconds;
  }
  return all;
}

/** The checks of each part, about the same work in each. */
export function deal(parts: number): string[][] {
  const all = units();
  return shard(Object.keys(all), parts, all);
}

function inPart(unit: string): boolean {
  const p = part();
  if (!p) return true;
  // Every part has to deal the same way: a check nobody dealt would be left
  // out of all of them.
  if (!(unit in units())) throw new Error("no cost for " + unit);
  return deal(p.of)[p.index]?.includes(unit) ?? false;
}

/** Of a suite's selected scenarios, those this part of the run has. */
export function mine(
  suite: Suite,
  names: readonly string[],
  here = linux,
): string[] {
  if (!here) return [];
  return names.filter((name) => inPart(suite + "/" + name));
}

/** Whether this part has a check that runs whole, in a sandbox of its own. */
export function has(check: keyof typeof wholeCost, here = linux): boolean {
  return here && inPart("whole/" + check);
}

export function shardCount(): number {
  const value = Deno.env.get("SWAMP_TEST_SHARDS");
  if (!value) return 4;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("SWAMP_TEST_SHARDS is a whole number from 1");
  }
  return n;
}

/**
 * Seconds each scenario took, by suite (the slower of the rigs, without the
 * "<rig>: " prefix). They decide only how work is dealt: shards and parts
 * are filled longest first. In a shard, a scenario not listed counts as 60.
 */
export const costs: Record<Suite, Record<string, number>> = {
  /** cluster/scenarios.ts */
  controller: {
    "standalone plan is read only and stale inputs cannot apply": 10,
    "operation saved before polling and one enrollment on repeat": 122,
    "claim exclusion, stale generation for same run and stale release": 10,
    "create failed stops the member and never creates twice": 14,
    "create missing stops the member and never creates twice": 6,
    "create cancelled stops the member and never creates twice": 11,
    "create with a lost reply recovers the machine and never creates twice": 90,
    "Hub outage before creation and after interrupted join": 150,
    "late check-in delay prevents smoke submission": 72,
    "Hub outage after submission preserves the pending smoke run": 80,
    "collision and tampered payloads stop before dispatch": 11,
    "refuse unknown initialization, corrupt or missing journals": 12,
    "independent measurement mismatch and validation refusal": 109,
    "operator recovery releases only the reconciled generation and preserves the machine":
      91,
    "SSH readiness timeout keeps the known machine and never starts bootstrap":
      92,
    "a login user that cannot own the serve refuses before initialization": 17,
    "edited and duplicate operator input fail closed": 2,
    "an unknown provider behavior is refused before any write": 3,
    "worker pools: a failed worker method blocks the apply and the next resumes it without minting again":
      212,
    "worker pools: clusters over one worker behavior each read their own worker's result":
      150,
    "worker pools: a standalone member gains pools and remote-only in place":
      239,
    "destroy: a reviewed plan removes only owned machines and revokes the member and worker tokens; a repeat changes nothing":
      189,
    "worker pools: the network paths follow the replicas and are gone before the serve":
      230,
    "destroy: refused while an apply holds the claim": 82,
    "destroy: stopped or failed at each step and gone on with by the next run":
      375,
    "destroy: a slow delete ends as pending and the next run ends it": 179,
    "destroy: a worker whose create failed is left and named": 138,
    "destroy: a member that does not answer; the plan says what stays valid":
      138,
    "destroy: the Hub's own machine and member are refused in the plan and before each delete":
      258,
    "destroy: a final backup that fails removes nothing; backups go only when chosen":
      146,
    "scale: more workers and fewer in place; an apply leaves the extra ones alone":
      260,
    "scale: changed labels and sizes replace one worker at a time": 215,
    "scale: a worker still draining stops it and the same command goes on": 140,
    "scale: a create or delete that fails or is not answered is done once in the end":
      265,
    "scale: a create and a delete still pending are gone on with": 330,
    "scale: a worker whose machine is already gone": 150,
    "scale: a run killed at any change goes on with the same command": 200,
    "scale: to no workers needs a serve that runs steps itself": 205,
    "drift: a report reads only and refuses while the cluster is changed": 256,
    "drift: a stopped serve is started again; a stale check-in replaces nothing":
      330,
    "drift: a serve with missing files is reinstalled; one without its repo is not":
      436,
    "drift: workers stopped or without files or with an expired token": 460,
    "drift: a worker whose machine is gone": 251,
    "drift: the Hub or the provider does not answer": 277,
    "drift: an unknown machine in the way is a person's": 129,
    "drift: network paths someone changed are set again": 204,
  },
  /** cluster/acceptance.ts, over the offline rigs */
  acceptance: {
    "plan on an empty environment": 49,
    "first apply": 130,
    "repeat apply": 186,
    "lost create response": 166,
    "interrupted bootstrap": 175,
    "unowned machine with the same name": 231,
    "Hub unavailable": 240,
    "credential handling": 209,
    "plan with worker pools": 40,
    "first apply with worker pools": 231,
    "repeat apply reuses every worker": 351,
    "step placed on the wrong pool": 200,
    "two clusters in parallel over shared behaviors": 400,
    "three clusters in parallel with calls longer than the lock wait": 300,
    "credential handling with worker tokens": 333,
    "a worker that cannot reach the serve": 250,
    "scale through its workflow and cancelled midway": 310,
    "drift report and repair through their workflows": 410,
  },
  /** serve/scenarios.ts and serve/deliver_scenarios.ts */
  serve: {
    "first apply, repeat and guarded member capability": 42,
    "remote-only switched in place with a listener and a placed smoke": 81,
    "reopen after lost acknowledgement of each guest effect": 312,
    "accepted exchange with lost reply reuses native join on restart": 37,
    "ADV-1-2 Hub visibility before local success preserves the token": 33,
    "ADV-1-1 a remote file with the wrong owner or mode blocks use": 97,
    "pending before, during and after enrollment": 44,
    "uncertain issuance without a file cannot remint": 29,
    "expired stage, refused link and collisions fail closed": 56,
    "reject stale, historical or inconsistent identity and runtime": 123,
    "claim lost between writes, checkpoint binding and input validation": 10,
    "concurrent controllers cannot interleave effects": 28,
    "reject wrong artifacts, guest architecture, grants and client": 43,
    "reject failed copies, exec failures and a wrong or unpinned host key": 32,
    "absolute deadline includes a stalled command": 3,
    "fresh inspect and final claim check on each dispatch": 27,
    "behavior writes a sanitized observation only under composition": 37,
    "guest digest, extraction and version failures never activate": 15,
    "a Hub read consuming the entire deadline still leaves enrollment pending":
      8,
    "runtime-only credential source failure is never forwarded": 3,
    "refuse unexpected origin, peer or grant on retry": 41,
    "deliver a vault value into a 0600 file in the owner's 0700 directory": 8,
    "deliver the output of a command on the Hub": 8,
    "deliver the output of a command on another member over SSH": 8,
    "replace a file atomically and leave nothing beside it": 2,
    "refuse a symlink, a wide mode and a foreign owner": 15,
    "refuse a wrong host key before any byte is sent": 17,
    "a digest mismatch replaces nothing": 2,
    "a deadline ends a stalled source and a stalled delivery": 13,
    "a failing source command delivers nothing": 36,
    "ssh is given no secret, no key and no ssh_config": 2,
  },
  /** cluster/live_acceptance.ts */
  live: {
    "plan on an empty environment": 44,
    "first apply": 217,
    "repeat apply": 288,
    "lost create response": 226,
    "interrupted bootstrap": 415,
    "unowned machine with the same name": 226,
    "Hub unavailable": 317,
    "credential handling": 401,
    "first apply with worker pools": 635,
    "repeat apply reuses every worker": 974,
    "backup and restore on the same machine": 1002,
    "restore onto a new machine": 600,
    "restore with worker pools": 1107,
    "destroy with a final backup": 663,
    "upgrade to another build": 371,
    "an upgrade whose serve fails goes back": 529,
    "an upgrade with a worker that does not come back": 731,
    "an upgrade stopped at each step goes on": 450,
    "an upgrade stopped at each step on its way back": 450,
    "rotate every credential": 450,
    "a rotation whose serve fails goes back": 770,
    "a rotation with a worker that is offline": 560,
    "a rotation stopped at each step goes on": 510,
  },
  /** ../aster/check_environment.ts: a sandbox each, some on one rig only */
  environment: {
    "nox: nine machines planned": 86,
    "nox: stopped with five of nine machines and retried": 633,
    "ssh: stopped with five of nine machines and retried": 576,
    "nox: killed with five of nine machines and retried": 565,
    "nox: cancelled with five of nine machines and retried": 387,
    "nox: one of three clusters fails and is retried": 842,
    "nox: a machine that does not match is refused": 475,
    "nox: two environment applies at once": 749,
  },
};

/** The checks that run whole, each in a sandbox of its own. */
export const wholeCost = {
  "member": 205,
  "member through sudo": 290,
  "member switched to remote-only": 322,
  "serve-hub": 267,
  "federation hub": 115,
  "worker": 292,
};

/** A scenario's recorded seconds, with or without its "<rig>: " prefix. */
function costOf(name: string, costs: Record<string, number>) {
  return costs[name] ?? costs[name.replace(/^\w+: /, "")] ?? 60;
}

/**
 * Spread names over at most `n` shards, longest first onto the lightest
 * shard. Each shard keeps the names' given order.
 */
export function shard(
  names: readonly string[],
  n: number,
  costs: Record<string, number>,
): string[][] {
  const of = (name: string) => costOf(name, costs);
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
  if (!value) return Math.ceil((navigator.hardwareConcurrency || 4) * 1.5);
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

/** What a sandbox took, and each scenario in it, for SWAMP_TEST_TIMES. */
async function times(script: string, stdout: string, ms: number) {
  const file = Deno.env.get("SWAMP_TEST_TIMES");
  if (!file) return;
  const check = script.slice(script.lastIndexOf("/") + 1);
  const seconds = (n: number) => Math.round(n / 1000);
  const out = [{ check, sandbox: true, seconds: seconds(ms) } as unknown];
  for (const text of stdout.split("\n")) {
    try {
      const { name, ms } = JSON.parse(text);
      if (name && ms) out.push({ check, name, seconds: seconds(ms) });
    } catch { /* not a result line */ }
  }
  await Deno.writeTextFile(
    file,
    out.map((line) => JSON.stringify(line) + "\n").join(""),
    { append: true },
  );
}

/**
 * Of the sandboxes a full run asks for at once, the longest gets a slot
 * first, whichever file it is in: it decides when the run ends. The others
 * wait up to three seconds before they ask, the shorter the longer.
 */
function headStart(seconds: number) {
  if (mode() === "fast") return 0;
  const longest = Math.max(...Object.values(units()));
  return 3000 * (1 - Math.min(1, seconds / longest));
}

/** One sandbox run of about `seconds`, once a slot is free. */
export async function inSlot(
  script: string | URL,
  args: string[],
  seconds = 0,
) {
  await new Promise((resolve) => setTimeout(resolve, headStart(seconds)));
  const held = await slot();
  const started = performance.now();
  try {
    const result = await sandbox(script, args);
    await times(String(script), result.stdout, performance.now() - started);
    return result;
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
  costs: Record<string, number> = {},
) {
  const results = await Promise.all(
    groups.map((group) =>
      inSlot(script, group, group.reduce((sum, n) => sum + costOf(n, costs), 0))
    ),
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
