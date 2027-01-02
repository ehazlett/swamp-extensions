/**
 * The offline check of `@ehazlett/swamp/worker`. Inside the harness sandbox
 * (bubblewrap: no network but its own loopback) it brings up:
 *
 * - a **member**: a real swamp serve from this machine's swamp (the pinned
 *   build), with TLS from its own CA, token auth and `user:serve-admin` as
 *   its admin, in serve's member layout (`root`, `repo`, `home`, `config`,
 *   `club`, `signin`, `ca`, and the local admin token file `admin`), behind
 *   its own sshd;
 * - a **worker** machine behind another sshd, with nothing on it;
 * - a scratch swamp repo with the pinned `@swamp/ssh`, a fleet for each
 *   machine and the worker behavior, run through the swamp CLI.
 *
 * Every scenario runs a real method. The worker gets the real pinned release
 * archive through a fake `curl` (checked by digest by serve-hub's `binary`
 * operation), and its unit runs the real `swamp worker connect`. What the
 * sandbox cannot be, and stands in for: systemd (`systemctl` is a fake that
 * starts the unit's ExecStart with its environment and stops it with one
 * SIGTERM, as KillMode=mixed does), root (each login is the service
 * account), and the member's pass: an online serve vouches for the workers
 * it enrolls, so they need no Swamp Club sign-in of their own; this one is
 * offline, so the worker gets the sandbox's cached sign-in.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_worker.ts <release archive>
 *
 * It prints one JSON line per scenario, then one for the secret scan.
 * worker_test.ts runs it.
 */
import assert from "node:assert/strict";
import { sshTarget } from "../../provider/contract/contract.ts";
import {
  insideSandbox,
  Repo,
  settled,
  Sshd,
} from "../../provider/contract/ssh_harness.ts";
import { inSlot } from "../test_plan.ts";
import { Audit, walk } from "../cluster/audit.ts";
import { certificates, waitReady } from "../serve/check_member.ts";
import { release } from "../serve/state.ts";
import {
  workerSettings,
  type WorkerSettingsInput,
  workerUnit,
} from "./worker.ts";

const here = (file: string) => new URL(file, import.meta.url);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const VAULT = "default";
const PORT = 9443;
const SERVER = "https://localhost:" + PORT;
const NAME = "w1";

export interface Line {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/** Every line any command here printed, for the audit. */
const transcript: string[] = [];

async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    stdin?: string;
    keep?: boolean;
  } = {},
) {
  const child = new Deno.Command(command, {
    cwd: options.cwd,
    args,
    env: options.env,
    clearEnv: options.clearEnv,
    signal: AbortSignal.timeout(300000),
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(options.stdin));
    await writer.close();
  }
  const result = await child.output();
  const out = text(result.stdout);
  const err = text(result.stderr);
  if (options.keep !== false) transcript.push(out, err);
  return { success: result.success, out, err };
}

/**
 * systemd's part, for the sandbox. `start` runs the unit's ExecStart in its
 * working directory with only its Environment=; `stop --no-block` sends the
 * main process one SIGTERM (KillMode=mixed) and the unit is `deactivating`
 * until it exits; `restart` stops, waits and starts.
 */
export function fakeSystemctl(units: string, state: string) {
  return `#!/bin/sh
units='${units}' state='${state}'
echo "$*" >> "$state/calls"
alive() { p=$(cat "$state/$1.pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null; }
start() {
  u=$1 f=$units/$1.service
  [ -f "$f" ] || exit 5
  alive "$u" && return 0
  rm -f "$state/$u.stopping"
  wd=$(sed -n 's/^WorkingDirectory=//p' "$f")
  cmd=$(sed -n 's/^ExecStart=//p' "$f")
  set --
  for e in $(sed -n 's/^Environment=//p' "$f"); do set -- "$@" "$e"; done
  n=$(( $(cat "$state/$u.starts" 2>/dev/null || echo 0) + 1 ))
  echo $n > "$state/$u.starts"
  setsid env -i PATH=/usr/bin:/bin "$@" /bin/sh -c '
    echo $$ > "$1"; cd "$2"; shift 2; exec "$@"' \\
    sh "$state/$u.pid" "$wd" $cmd < /dev/null >> "$state/$u.log" 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10; do alive "$u" && return 0; sleep 0.2; done
  exit 1
}
stop() {
  p=$(cat "$state/$1.pid" 2>/dev/null) || return 0
  alive "$1" || return 0
  touch "$state/$1.stopping"
  kill -TERM "$p" 2>/dev/null || true
}
u=\${2%.service}
case $1 in
daemon-reload) exit 0 ;;
is-enabled) [ "$2" = --quiet ] && u=\${3%.service}; [ -f "$state/$u.enabled" ] ;;
enable) touch "$state/$u.enabled" ;;
disable) rm -f "$state/$u.enabled" ;;
is-active)
  if alive "$u"; then
    if [ -f "$state/$u.stopping" ]; then echo deactivating; else echo active; fi
    exit 0
  fi
  echo inactive; exit 3 ;;
start) start "$u" ;;
stop) [ "$2" = --no-block ] && u=\${3%.service}; stop "$u" ;;
restart)
  stop "$u"
  for i in $(seq 1 300); do alive "$u" || break; sleep 0.2; done
  start "$u" ;;
*) exit 1 ;;
esac
`;
}

/** curl for the worker: the pinned archive for any HTTPS URL. */
export function fakeCurl(archive: string, log: string) {
  return `#!/bin/sh
# A request with its settings on standard input is a real one, to the serve.
case " $* " in *" -K - "*) exec /usr/bin/curl "$@" ;; esac
out= url=
while [ $# -gt 0 ]; do
  case $1 in
  -o) out=$2; shift 2 ;;
  -w|--max-time|--proto|--proto-redir) shift 2 ;;
  --) url=$2; shift 2 ;;
  -*) shift ;;
  *) url=$1; shift ;;
  esac
done
echo "curl $url" >> '${log}'
case $url in https://*) cp '${archive}' "$out" ;; *) exit 6 ;; esac
`;
}

/** The first JSON value swamp printed, after any banner line. */
function json(out: string) {
  const start = out.search(/^[[{]/m);
  assert(start >= 0, "no JSON in: " + out.slice(0, 500));
  return JSON.parse(out.slice(start));
}

interface Bench {
  base: string;
  settings: WorkerSettingsInput;
  root: string;
  member: string;
  state: string;
  audit: Audit;
  define(name: string, settings: unknown): Promise<void>;
  run(
    definition: string,
    method: string,
  ): Promise<{
    success: boolean;
    out: string;
    record: Record<string, unknown> | null;
  }>;
  /** A swamp command on the member's serve, as its admin, from here. */
  admin(args: string[]): Promise<unknown>;
  /** Add the worker's current tokens to the audit. */
  learnTokens(): Promise<void>;
  calls(): Promise<string[]>;
  starts(): Promise<number>;
  pid(): Promise<number | null>;
}

type Scenario = (b: Bench) => Promise<void>;
type Rec = Record<string, unknown>;
const summary = (r: Rec | null) => (r?.summary ?? {}) as Rec;
const steps = (r: Rec | null) =>
  Object.fromEntries(
    ((r?.steps ?? []) as { step: string; result: Rec }[]).map((
      s,
    ) => [s.step, s.result]),
  );
const tokenRow = async (b: Bench) =>
  ((await b.admin(["worker", "token", "list"])) as Rec[]).find((t) =>
    t.name === NAME
  ) as Rec | undefined;
const workerRow = async (b: Bench) =>
  ((await b.admin(["worker", "list", "--all"])) as { workers: Rec[] })
    .workers.find((w) => w.name === NAME);
const serverTokens = async (b: Bench) =>
  ((await b.admin(["access", "token", "list"])) as Rec[]).filter((t) =>
    t.principalId === "worker:" + NAME && t.effectiveState === "active"
  );
const mode = async (path: string) => (await Deno.stat(path)).mode! & 0o777;
let firstMachine = "";
let rotatedServer = "";

export const scenarios: Record<string, Scenario> = {
  async "install puts the pinned swamp, the account, CA and unit in place"(
    b,
  ) {
    await b.define(NAME, b.settings);
    const ran = await b.run(NAME, "install");
    assert(ran.success, ran.out.slice(-3000));
    const st = steps(ran.record);
    assert.equal(st.binary.binary, "installed");
    assert.equal(st.account.created, false);
    assert.equal(st.unit.unit, "installed");
    assert.equal(summary(ran.record).ca, "copied");
    const s = workerSettings.parse(b.settings);
    const l = s.layout;
    assert.equal(
      await Deno.readTextFile(l.unitDir + "/" + l.unit + ".service"),
      workerUnit(s),
    );
    assert.equal(await mode(l.unitDir + "/" + l.unit + ".service"), 0o644);
    for (const d of ["", "/home", "/cache", "/secrets"]) {
      assert.equal(await mode(l.root + d), 0o700, l.root + d);
    }
    assert.equal(await mode(l.root + "/ca.pem"), 0o600);
    assert.equal(
      await Deno.readTextFile(l.root + "/ca.pem"),
      await Deno.readTextFile(b.member + "/ca"),
    );
    assert.equal(
      (await run(l.binary, ["--version"])).out.trim(),
      "swamp " + release.version,
    );
    // Installed, not started.
    assert.equal(await b.starts(), 0);
  },

  async "a repeated install changes nothing"(b) {
    const before = (await b.calls()).length;
    const ran = await b.run(NAME, "install");
    assert(ran.success, ran.out.slice(-2000));
    const st = steps(ran.record);
    assert.equal(st.binary.binary, "kept");
    assert.equal(st.unit.unit, "kept");
    assert.equal(summary(ran.record).ca, "kept");
    // Only reads: is-active from the probe.
    const calls = (await b.calls()).slice(before);
    assert(calls.every((c) => c.startsWith("is-active")), calls.join("|"));
  },

  async "deliverToken mints both tokens on the member into 0600 files"(b) {
    const ran = await b.run(NAME, "deliverToken");
    assert(ran.success, ran.out.slice(-3000));
    assert.equal(summary(ran.record).token, "minted");
    assert.equal(summary(ran.record).serverToken, "minted");
    const secrets = ran.record?.secrets as Rec[];
    assert.equal(secrets.length, 2);
    for (const f of ["token", "server-token"]) {
      assert.equal(await mode(b.root + "/secrets/" + f), 0o600);
    }
    await b.learnTokens();
    const row = await tokenRow(b);
    assert.equal(row?.state, "unused");
    assert.equal(row?.maxEnrollments, 1);
    assert.deepEqual(row?.labels, { pool: "build", region: "lab" });
    // 30 days, the decided lifetime.
    const days = (Date.parse(String(row?.expiresAt)) - Date.now()) / 864e5;
    assert(days > 29.9 && days <= 30, String(days));
    assert.equal((await serverTokens(b)).length, 1);
  },

  async "a repeated deliverToken mints and delivers nothing"(b) {
    const servers = await serverTokens(b);
    const ran = await b.run(NAME, "deliverToken");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(summary(ran.record).token, "kept");
    assert.equal(summary(ran.record).serverToken, "kept");
    assert.deepEqual(ran.record?.secrets, []);
    assert.deepEqual(
      (await serverTokens(b)).map((t) => t.name),
      servers.map((t) => t.name),
    );
  },

  async "a lost or stale token file is revealed again, not minted"(b) {
    const before = await Deno.readTextFile(b.root + "/secrets/token");
    await Deno.remove(b.root + "/secrets/token");
    const ran = await b.run(NAME, "deliverToken");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(summary(ran.record).token, "revealed");
    assert.equal(summary(ran.record).serverToken, "kept");
    assert.equal(await Deno.readTextFile(b.root + "/secrets/token"), before);
    // A file that holds another credential (a rotate that stopped short) is
    // replaced with the current one.
    await Deno.writeTextFile(
      b.root + "/secrets/token",
      "w1.stale-credential-that-is-not-current\n",
      { mode: 0o600 },
    );
    const stale = await b.run(NAME, "deliverToken");
    assert(stale.success, stale.out.slice(-2000));
    assert.equal(summary(stale.record).token, "revealed");
    assert.equal(await Deno.readTextFile(b.root + "/secrets/token"), before);
  },

  async "connect starts the real worker, which enrolls bound to its machine id"(
    b,
  ) {
    // Stands in for the member's pass: an online serve vouches for its
    // workers, and this one is offline. The worker gets the sandbox's cached
    // sign-in instead, in the config dir its unit names.
    const cfg = b.root + "/home/config";
    await Deno.mkdir(cfg, { recursive: true, mode: 0o700 });
    for (const f of ["auth.json", "auth_verified.json"]) {
      await Deno.copyFile(
        Deno.env.get("SWAMP_CONFIG_DIR") + "/" + f,
        cfg + "/" + f,
      );
    }
    const ran = await b.run(NAME, "connect");
    assert(ran.success, ran.out.slice(-3000));
    assert.equal(summary(ran.record).start, "started");
    assert.equal(summary(ran.record).bound, true);
    const machine = String(ran.record?.machineId);
    assert.match(machine, /^[0-9a-f-]{36}$/);
    assert.equal(
      (await Deno.readTextFile(b.root + "/cache/machine-id")).trim(),
      machine,
    );
    firstMachine = machine;
    const w = await workerRow(b);
    assert.equal(w?.status, "idle");
    assert.deepEqual(w?.labels, { pool: "build", region: "lab" });
    const row = await tokenRow(b);
    assert.equal(row?.state, "enrolled");
    assert.deepEqual(
      (row?.bindings as Rec[]).map((x) => x.machineId),
      [machine],
    );
  },

  async "a repeated connect restarts nothing"(b) {
    const pid = await b.pid();
    const starts = await b.starts();
    const ran = await b.run(NAME, "connect");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(summary(ran.record).start, "unchanged");
    assert.equal(await b.pid(), pid);
    assert.equal(await b.starts(), starts);
  },

  async "health reads the unit and the member's view: healthy"(b) {
    const before = (await b.calls()).length;
    const ran = await b.run(NAME, "health");
    assert(ran.success, ran.out.slice(-2000));
    const s = summary(ran.record);
    assert.equal(s.healthy, true, JSON.stringify(s));
    assert.equal(s.status, "idle");
    assert.equal(s.tokenState, "enrolled");
    assert.equal(s.serverTokens, 1);
    const calls = (await b.calls()).slice(before);
    assert(calls.every((c) => c.startsWith("is-active")), calls.join("|"));
  },

  async "a restart keeps the worker's identity on the same token"(b) {
    const drained = await b.run(NAME, "drain");
    assert(drained.success, drained.out.slice(-2000));
    assert.equal(summary(drained.record).stop, "stopped");
    assert.equal((await workerRow(b))?.status, "disconnected");
    const ran = await b.run(NAME, "connect");
    assert(ran.success, ran.out.slice(-3000));
    assert.equal(summary(ran.record).start, "started");
    assert.equal(ran.record?.machineId, firstMachine);
    assert.equal(summary(ran.record).bound, true);
    const row = await tokenRow(b);
    assert.equal(row?.state, "enrolled");
    assert.deepEqual(
      (row?.bindings as Rec[]).map((x) => x.machineId),
      [firstMachine],
    );
    assert.equal((await workerRow(b))?.status, "idle");
  },

  async "drain stops the worker with one SIGTERM, on which swamp drains"(b) {
    const before = (await b.calls()).length;
    const drained = await b.run(NAME, "drain");
    assert(drained.success, drained.out.slice(-2000));
    assert.equal(summary(drained.record).stop, "stopped");
    // One stop: systemd's one SIGTERM to the main process (KillMode=mixed).
    const calls = (await b.calls()).slice(before);
    assert.deepEqual(calls.filter((c) => !c.startsWith("is-active")), [
      "stop --no-block swamp-worker.service",
    ]);
    // The real worker took the signal as a drain, and the member saw it go.
    const log = await Deno.readTextFile(b.state + "/swamp-worker.log");
    assert.match(
      log.slice(log.lastIndexOf("Draining")),
      /^Draining \(received shutdown signal\)[\s\S]*Drain complete[\s\S]*Worker stopped: received shutdown signal/,
    );
    assert.equal((await workerRow(b))?.status, "disconnected");
    // A drained worker is not signalled again.
    const again = await b.run(NAME, "drain");
    assert(again.success);
    assert.equal(summary(again.record).stop, "inactive");
  },

  async "rotate replaces both tokens and the worker keeps working"(b) {
    const up = await b.run(NAME, "connect");
    assert(up.success, up.out.slice(-2000));
    const token = await Deno.readTextFile(b.root + "/secrets/token");
    const server = await Deno.readTextFile(b.root + "/secrets/server-token");
    const oldServers = (await serverTokens(b)).map((t) => t.name);
    const ran = await b.run(NAME, "rotate");
    assert(ran.success, ran.out.slice(-3000));
    const s = summary(ran.record);
    assert.equal(s.token, "replaced");
    assert.deepEqual([s.newServerToken, s.oldServerToken], [
      "accepted",
      "refused",
    ]);
    await b.learnTokens();
    assert.notEqual(await Deno.readTextFile(b.root + "/secrets/token"), token);
    assert.notEqual(
      await Deno.readTextFile(b.root + "/secrets/server-token"),
      server,
    );
    assert.equal(await mode(b.root + "/secrets/token"), 0o600);
    const now = (await serverTokens(b)).map((t) => t.name);
    assert.deepEqual(now, [s.serverToken]);
    assert(!oldServers.includes(String(s.serverToken)));
    rotatedServer = String(s.serverToken);
    assert.equal(s.bound, true);
    assert.equal(ran.record?.machineId, firstMachine);
    assert.equal((await workerRow(b))?.status, "idle");
    const health = await b.run(NAME, "health");
    assert.equal(summary(health.record).healthy, true);
    const dir = b.root + "/secrets/";
    const names = async () =>
      (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).toSorted();
    assert.deepEqual(await names(), ["server-token", "token"]);

    // The old enrollment token takes no worker in, on another machine or on
    // this one.
    await Deno.writeTextFile(dir + "token.before", token, { mode: 0o600 });
    const l = workerSettings.parse(b.settings).layout;
    const tried = await new Deno.Command("timeout", {
      args: [
        "40",
        l.binary,
        "worker",
        "connect",
        workerSettings.parse(b.settings).url,
        "--token-file",
        dir + "token.before",
        "--server-token-file",
        dir + "server-token",
        "--cache-dir",
        b.root + "/cache",
        "--ca-cert",
        b.root + "/ca.pem",
      ],
      // As its unit runs it.
      cwd: b.root,
      clearEnv: true,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: b.root,
        SWAMP_HOME: b.root + "/home",
        SWAMP_CONFIG_DIR: b.root + "/home/config",
        SWAMP_NO_TELEMETRY: "1",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    await Deno.remove(dir + "token.before");
    const said = new TextDecoder().decode(tried.stdout) +
      new TextDecoder().decode(tried.stderr);
    assert(!tried.success && tried.code !== 124, said.slice(-1000));
    assert.match(said, /token/i, said.slice(-1000));
    assert.equal((await workerRow(b))?.status, "idle");
  },

  async "rotate takes over from expired and missing tokens, and from a rotation that stopped short"(
    b,
  ) {
    // Stopped short: the worker is drained, its token revoked, its files
    // gone, and the server token from before still waits to be tried.
    const secrets = b.root + "/secrets/";
    assert((await b.run(NAME, "drain")).success);
    await b.admin(["worker", "token", "revoke", NAME]);
    await Deno.copyFile(secrets + "server-token", secrets + "server-token.old");
    await Deno.remove(secrets + "token");
    await Deno.remove(secrets + "server-token");
    const on = await b.run(NAME, "rotate");
    assert(on.success, on.out.slice(-3000));
    assert.equal(summary(on.record).oldServerToken, "refused");
    assert.equal(on.record?.machineId, firstMachine);
    await b.learnTokens();

    // A token past its date.
    assert((await b.run(NAME, "drain")).success);
    await b.admin(["worker", "token", "revoke", NAME]);
    await b.admin([
      "worker",
      "token",
      "create",
      NAME,
      "--max-enrollments",
      "1",
      "--duration",
      "1m",
      "--label",
      "pool=build",
      "--label",
      "region=lab",
    ]);
    // swamp takes no shorter one.
    await new Promise((r) => setTimeout(r, 61000));
    assert.equal((await tokenRow(b))?.effectiveState, "expired");
    const late = await b.run(NAME, "rotate");
    assert(late.success, late.out.slice(-3000));
    await b.learnTokens();
    assert.equal(summary(late.record).tokenState, "enrolled");
    rotatedServer = String(summary(late.record).serverToken);
    const servers = (await serverTokens(b)).map((t) => t.name);
    assert.deepEqual(servers, [rotatedServer]);
    assert.equal(summary((await b.run(NAME, "health")).record).healthy, true);
  },

  async "update restarts a changed worker on the same token, and then leaves it alone"(
    b,
  ) {
    const token = await Deno.readTextFile(b.root + "/secrets/token");
    const starts = await b.starts();
    const other = structuredClone(b.settings);
    other.concurrency = 2;
    await b.define("w1-update", other);
    // Another build in place of the pinned one: the worker runs on.
    const l = workerSettings.parse(other).layout;
    await Deno.writeTextFile(l.binary + ".other", "#!/bin/sh\n", {
      mode: 0o755,
    });
    await Deno.rename(l.binary + ".other", l.binary);
    const ran = await b.run("w1-update", "update");
    assert(ran.success, ran.out.slice(-3000));
    const s = summary(ran.record);
    assert.deepEqual(
      [s.changed, s.binary, s.unit, s.stop, s.start, s.bound],
      [true, "installed", "installed", "stopped", "started", true],
    );
    assert.equal(ran.record?.machineId, firstMachine);
    assert.equal(await b.starts(), starts + 1);
    assert.equal(await Deno.readTextFile(b.root + "/secrets/token"), token);
    assert.equal((await workerRow(b))?.status, "idle");

    const pid = await b.pid();
    const again = await b.run("w1-update", "update");
    assert(again.success, again.out.slice(-2000));
    assert.equal(summary(again.record).changed, false);
    assert.equal(summary(again.record).start, "unchanged");
    assert.equal(await b.pid(), pid);

    // Labels the token does not hold: refused with the worker left running.
    const relabel = { ...other, labels: { pool: "deploy" } };
    await b.define("w1-update-labels", relabel);
    const refused = await b.run("w1-update-labels", "update");
    assert(!refused.success);
    assert.match(refused.out, /worker step token failed: labels-changed/);
    assert.equal(await b.pid(), pid);
  },

  async "changed labels on an existing token are refused"(b) {
    const other = structuredClone(b.settings);
    other.labels = { pool: "deploy" };
    await b.define("w1-relabel", other);
    const ran = await b.run("w1-relabel", "deliverToken");
    assert(!ran.success);
    assert.match(ran.out, /worker step token failed: labels-changed/);
  },

  async "remove drains, deletes the unit and files, and revokes the tokens"(
    b,
  ) {
    const ran = await b.run(NAME, "remove");
    assert(ran.success, ran.out.slice(-3000));
    const s = workerSettings.parse(b.settings);
    const l = s.layout;
    for (
      const path of [
        l.unitDir + "/" + l.unit + ".service",
        l.root + "/secrets/token",
        l.root + "/secrets/server-token",
      ]
    ) {
      await assert.rejects(Deno.stat(path), Deno.errors.NotFound, path);
    }
    assert.equal((await tokenRow(b))?.state, "revoked");
    assert.equal((await serverTokens(b)).length, 0);
    assert.equal((await workerRow(b))?.status, "disconnected");
    assert.equal(summary(ran.record).revokedServerTokens, 1);
    assert(rotatedServer);
    // Again: nothing left to do, and nothing fails.
    const again = await b.run(NAME, "remove");
    assert(again.success, again.out.slice(-2000));
    assert.equal(summary(again.record).stop, "inactive");
  },

  async "a removed worker takes other labels, and revoke ends its tokens from the member alone"(
    b,
  ) {
    const other = {
      ...structuredClone(b.settings),
      labels: { pool: "deploy" },
    };
    await b.define("w1-again", other);
    for (const method of ["install", "deliverToken"]) {
      const ran = await b.run("w1-again", method);
      assert(ran.success, method + ": " + ran.out.slice(-3000));
    }
    await b.learnTokens();
    const row = await tokenRow(b);
    assert.deepEqual(row?.labels, { pool: "deploy" });
    assert.notEqual(row?.state, "revoked");
    assert.equal((await serverTokens(b)).length, 1);
    // The worker's machine is never asked: at this address there is none.
    const l = workerSettings.parse(b.settings).layout;
    const calls = (await b.calls()).length;
    const lost = structuredClone(other) as WorkerSettingsInput;
    (lost.target as Rec).host = "no-such-host";
    await b.define("w1-lost", lost);
    assert(!(await b.run("w1-lost", "health")).success);
    const ran = await b.run("w1-lost", "revoke");
    assert(ran.success, ran.out.slice(-3000));
    assert.equal(ran.record?.phase, "revoked");
    assert.equal(summary(ran.record).revokedServerTokens, 1);
    assert.equal((await tokenRow(b))?.state, "revoked");
    assert.equal((await serverTokens(b)).length, 0);
    assert.equal((await b.calls()).length, calls);
    await Deno.stat(l.root + "/secrets/token");
    // Again: nothing left to revoke, and nothing fails.
    assert((await b.run("w1-lost", "revoke")).success);
  },
};

async function check(archive: string, names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const audit = new Audit();
  const printed: string[] = [];
  const fakes = base + "/fakes";
  const state = base + "/systemd";
  const member = base + "/member";
  const units = base + "/units";
  const root = base + "/worker";
  await Deno.mkdir(fakes);
  await Deno.mkdir(state);
  await Deno.mkdir(units);
  await Deno.mkdir(base + "/bin");
  await Deno.mkdir(member, { mode: 0o700 });
  await Deno.writeTextFile(fakes + "/systemctl", fakeSystemctl(units, state), {
    mode: 0o755,
  });
  await Deno.writeTextFile(
    fakes + "/curl",
    fakeCurl(archive, state + "/curl.log"),
    { mode: 0o755 },
  );
  for (const tool of ["useradd", "runuser"]) {
    await Deno.writeTextFile(
      fakes + "/" + tool,
      `#!/bin/sh\necho "${tool} $*" >> ${state}/calls\nexit 1\n`,
      { mode: 0o755 },
    );
  }
  const swampBin = (await run("sh", ["-c", "command -v swamp"])).out.trim();
  const path = Deno.env.get("PATH")!;

  // The member, in serve's layout: its sign-in as a daemon has it.
  const config = Deno.env.get("SWAMP_CONFIG_DIR")!;
  const auth = JSON.parse(await Deno.readTextFile(config + "/auth.json"));
  const proof = JSON.parse(
    await Deno.readTextFile(config + "/auth_verified.json"),
  );
  const b64url = (s: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(s)))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const signin = b64url(proof.proof) + "." + proof.signature;
  audit.add("Swamp Club key", auth.apiKey);
  audit.add("sign-in token", signin);
  for (const d of ["home", "config"]) {
    await Deno.mkdir(member + "/" + d, { mode: 0o700 });
  }
  await Deno.writeTextFile(member + "/club", auth.apiKey, { mode: 0o600 });
  // As serve writes it: the unit's EnvironmentFile.
  await Deno.writeTextFile(
    member + "/signin",
    "SWAMP_SIGNIN_TOKEN=" + signin + "\n",
    { mode: 0o600 },
  );
  const memberEnv = {
    PATH: path,
    HOME: member,
    SWAMP_HOME: member + "/home",
    SWAMP_CONFIG_DIR: member + "/config",
    SWAMP_API_KEY_FILE: member + "/club",
    SWAMP_SIGNIN_TOKEN: signin,
    SWAMP_NO_TELEMETRY: "1",
    SWAMP_NO_INBOX_NOTICE: "1",
    TMPDIR: base,
    DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
  };
  const local = async (args: string[], cwd = member + "/repo") => {
    const r = await run(swampBin, args, {
      cwd,
      env: memberEnv,
      clearEnv: true,
      keep: false,
    });
    assert(r.success, args.slice(0, 3).join(" ") + ": " + r.err + r.out);
    return r.out;
  };
  await local(["repo", "init", "repo", "--tool", "none"], member);
  const tls = base + "/tls";
  await certificates(tls);
  await Deno.copyFile(tls + "/ca.pem", member + "/ca");
  audit.add("member TLS key", await Deno.readTextFile(tls + "/member.key"));
  await local([
    "access",
    "token",
    "mint",
    "admin",
    "--principal",
    "user:serve-admin",
    "--duration",
    "1d",
    "--json",
  ]);
  const admin = json(
    await local(["access", "token", "reveal", "admin", "--yes", "--json"]),
  ).token as string;
  audit.add("member admin token", admin);
  await Deno.writeTextFile(member + "/admin", admin, { mode: 0o600 });
  const serve = new Deno.Command("/bin/sh", {
    cwd: member + "/repo",
    args: [
      "-c",
      'exec "$@" >> "$0" 2>&1',
      member + "/serve.log",
      swampBin,
      "serve",
      "--repo-dir",
      member + "/repo",
      "--host",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--auth-mode",
      "token",
      "--admins",
      "user:serve-admin",
      "--cert-file",
      tls + "/member.pem",
      "--key-file",
      tls + "/member.key",
      "--ca-cert",
      member + "/ca",
      "--no-schedule",
    ],
    env: memberEnv,
    clearEnv: true,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();

  const memberSshd = await Sshd.start(base, {
    name: "member-sshd",
    // member_script.ts makes a temporary file, and /tmp here is read-only.
    config: ["SetEnv PATH=" + fakes + ":" + path + " TMPDIR=" + base],
  });
  const workerSshd = await Sshd.start(base, {
    name: "worker-sshd",
    config: ["SetEnv PATH=" + fakes + ":" + path],
  });
  try {
    await waitReady(SERVER, member + "/ca");
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles("provider/contract", [
      here("../../provider/contract/contract.ts"),
      here("../../provider/contract/ssh_session.ts"),
    ]);
    await repo.addFiles(
      "swamp/serve",
      [
        "state.ts",
        "remote.ts",
        "deliver.ts",
        "hub.ts",
        "hub_script.ts",
        "claim_service.ts",
      ].map(
        (f) => here("../serve/" + f),
      ),
    );
    await repo.addFiles(
      "swamp/worker",
      [
        "worker.ts",
        "release.ts",
        "adopt_script.ts",
        "worker_script.ts",
        "member_script.ts",
      ].map(here),
    );
    const targets: Record<string, ReturnType<typeof sshTarget.parse>> = {};
    for (
      const [fleet, sshd] of [
        ["members", memberSshd],
        ["workers", workerSshd],
      ] as const
    ) {
      const key = await sshd.authorize();
      await repo.putSecret(VAULT, fleet + "-key", key.privateKey);
      await repo.define("@swamp/ssh", fleet, {
        name: fleet,
        identityContentMode: "agent",
        transport: {
          kind: "ssh",
          user: sshd.user,
          port: sshd.port,
          identitiesOnly: true,
          identityContent: "${{ vault.get('" + VAULT + "', '" + fleet +
            "-key') }}",
          hostKeys: [sshd.hostKey],
          controlMaster: { enabled: false },
        },
        hosts: [{ name: fleet.slice(0, -1), address: sshd.address }],
      });
      targets[fleet] = sshTarget.parse({
        address: sshd.address,
        port: sshd.port,
        user: sshd.user,
        hostKey: sshd.hostKey,
        hostKeyFingerprint: sshd.hostKeyFingerprint,
        key: { vault: VAULT, key: fleet + "-key" },
        fleet,
        host: fleet.slice(0, -1),
      });
    }
    const user = workerSshd.user;
    const settings: WorkerSettingsInput = {
      target: targets.workers,
      name: NAME,
      labels: { region: "lab", pool: "build" },
      url: "wss://localhost:" + PORT,
      ca: { pem: await Deno.readTextFile(member + "/ca") },
      release: {
        ...release,
        url: "https://artifacts.example.invalid/swamp/release.tar.gz",
      },
      layout: {
        root,
        owner: user,
        binary: base + "/bin/swamp",
        unit: "swamp-worker",
        unitDir: units,
      },
      member: {
        target: targets.members,
        account: user,
        root: member,
        binary: swampBin,
        server: SERVER,
      },
      drainTimeoutSec: 60,
    };

    const bench: Bench = {
      base,
      settings,
      root,
      member,
      state,
      audit,
      define: (name, s) => repo.define("@ehazlett/swamp/worker", name, s),
      async run(definition, method) {
        const r = await run("swamp", [
          "behavior",
          "run",
          definition,
          method,
          "--json",
        ], { cwd: repo.dir });
        printed.push(r.out, r.err);
        let record = null;
        try {
          record = JSON.parse(r.out).dataArtifacts?.[0]?.attributes ?? null;
        } catch { /* a failed run prints its error */ }
        return { success: r.success, out: r.out + r.err, record };
      },
      async admin(args) {
        const r = await run(swampBin, [
          ...args,
          "--server",
          SERVER,
          "--token-file",
          member + "/admin",
          "--ca-cert",
          member + "/ca",
          "--json",
        ], { cwd: base, env: memberEnv, clearEnv: true });
        assert(r.success, args.slice(0, 3).join(" ") + ": " + r.out + r.err);
        return json(r.out);
      },
      async learnTokens() {
        for (const f of ["token", "server-token"]) {
          const t = (await Deno.readTextFile(root + "/secrets/" + f)).trim();
          audit.add("worker " + f, t);
          audit.add("worker " + f + " secret", t.slice(t.indexOf(".") + 1));
        }
      },
      calls: async () =>
        (await Deno.readTextFile(state + "/calls").catch(() => ""))
          .split("\n").filter(Boolean),
      starts: async () =>
        Number(
          await Deno.readTextFile(state + "/swamp-worker.starts").catch(() =>
            "0"
          ),
        ),
      pid: async () => {
        const p = await Deno.readTextFile(state + "/swamp-worker.pid").catch(
          () => "",
        );
        return p ? Number(p) : null;
      },
    };

    let failed = false;
    for (const name of names) {
      const started = performance.now();
      const line: Line = { name, ok: true, ms: 0 };
      try {
        await scenarios[name](bench);
      } catch (error) {
        line.ok = false;
        const log = await Deno.readTextFile(state + "/swamp-worker.log")
          .catch(() => "");
        const calls = await Deno.readTextFile(state + "/calls").catch(() => "");
        line.error = String((error as Error).stack ?? error).slice(0, 4000) +
          "\n--- worker log\n" + log.slice(-3000) + "\n--- systemctl\n" +
          calls.slice(-1500) + "\n--- member serve\n" +
          (await Deno.readTextFile(member + "/serve.log").catch(() => ""))
            .slice(-4000);
        const hit = audit.find(line.error);
        if (hit) line.error = "a secret (" + hit.secret + ") is in a failure";
      }
      line.ms = Math.round(performance.now() - started);
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
      if (!line.ok) break;
    }
    // The scan: nothing swamp printed or left holds a secret. The worker's
    // secrets directory, the member's private directory and the sshds' key
    // files are the exceptions. The worker's own log is read too.
    audit.check(printed.join("\n"), "swamp's output");
    audit.check(transcript.join("\n"), "a command's output");
    const skip = (p: string) =>
      p.startsWith(root + "/secrets/") || p.startsWith(member + "/") ||
      p.startsWith(memberSshd.dir + "/") ||
      p.startsWith(workerSshd.dir + "/") ||
      p.startsWith(tls + "/") || p === base + "/bin/swamp" ||
      // The sandbox's own sign-in, which the member's files are made from.
      p.startsWith(base + "/config/") || p.startsWith(root + "/home/config/") ||
      p.endsWith(".tar.gz");
    let files = 0;
    await settled(async () => {
      files = 0;
      for await (const p of walk(base)) {
        if (skip(p)) continue;
        await audit.checkFile(p);
        files++;
      }
    });
    // The key pattern scan, but for the harness's own keys and the swamp
    // and deno executables, whose code holds PEM markers.
    await repo.audit(base, [
      memberSshd.dir,
      workerSshd.dir,
      tls,
      base + "/bin",
      member + "/home/deno",
      root + "/home/deno",
    ]);
    console.log(
      JSON.stringify({ scan: true, files, secrets: audit.names }),
    );
    if (failed) Deno.exitCode = 1;
  } finally {
    // Stop the worker, if a scenario left it running.
    const pid = await Deno.readTextFile(state + "/swamp-worker.pid").catch(
      () => "",
    );
    if (pid) {
      try {
        Deno.kill(Number(pid), "SIGKILL");
      } catch { /* gone */ }
    }
    try {
      serve.kill("SIGTERM");
    } catch { /* gone */ }
    await serve.status;
    await workerSshd.stop();
    await memberSshd.stop();
  }
}

export const allNames = Object.keys(scenarios);

/** Run the check in a new sandbox and return its lines. */
export async function runWorkerChecks(archive: string, names: string[]) {
  const r = await inSlot(here("check_worker.ts"), [archive, ...names]);
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map(
    (l) => JSON.parse(l) as Line | { scan: true; files: number },
  );
  return { lines, stderr: r.stderr, stdout: r.stdout, code: r.code };
}

if (import.meta.main) {
  assert(insideSandbox(), "run this through worker_test.ts");
  const [archive, ...rest] = Deno.args;
  await check(archive, rest.length ? rest : allNames);
}
