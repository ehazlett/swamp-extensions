/**
 * Test rig of the live acceptance suite (check_live.ts), inside the harness
 * sandbox. Everything the cluster's live mode talks to is real but the
 * machine provider's API and systemd:
 *
 * - **the Hub**: a real swamp serve of the pinned build, `federation.role:
 *   hub`, token auth, over HTTPS with a CA of the test's own. Its repo is the
 *   management repo: it holds the cluster, `@ehazlett/swamp/federation`,
 *   serve, the Nox provider and `@swamp/ssh`, and it runs `cluster-apply`
 *   (no placement). Members and the Hub's federation behavior reach it
 *   through a TCP relay the test can cut ({@link HubRelay}).
 * - **the provider**: `@ehazlett/aster/provider/nox` over the fake Nox API
 *   (rigs.ts), whose VM answers SSH at the harness sshd.
 * - **the member**: the sshd's login user. Serve installs its own helper and
 *   the pinned release there, and the member runs the real swamp: repo,
 *   grants, TLS and token auth, the join, the smoke run.
 *
 * What stands in, on the member's PATH (as in serve's real member check):
 * `systemctl` starts the unit's ExecStart with its environment, and `tar`
 * seeds the member's deno cache with esbuild from the local one once the
 * release is unpacked (a real member downloads it from npm once).
 */
import assert from "node:assert/strict";
import { machineName } from "../../provider/contract/contract.ts";
import { Repo, Sshd } from "../../provider/contract/ssh_harness.ts";
import {
  certificates,
  logTo,
  Serve,
  waitReady,
} from "../serve/check_member.ts";
import { builds, bytes, digest, release } from "../serve/state.ts";
import { shipped } from "./fixture.ts";
import { type ProviderRig, rigs } from "./rigs.ts";
import { initialize, joinKey, reconfigure, releaseFile } from "./setup.ts";
import {
  fakeCurl,
  fakeSystemctl as workerSystemctl,
} from "../worker/check_worker.ts";
import type { Acceptance } from "./acceptance.ts";
import { serveIdentity, workerIdentity } from "./validation.ts";

const here = (file: string) => new URL(file, import.meta.url);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
export const VAULT = "default";
/** The Hub vault the federation behavior mints join tokens into. */
export const JOINS = "joins";
export const HUB_NAME = "test-hub";
export const FEDERATION = "hub-federation";
const HUB_PORT = 18471;
const RELAY_PORT = 18472;
/** The Hub as the operator's CLI reaches it: directly. */
export const HUB_DIRECT = "https://localhost:" + HUB_PORT;
/** The Hub as members and its federation behavior reach it: the relay. */
export const HUB = "https://localhost:" + RELAY_PORT;
const files = ["club", "signin", "key", "cert", "ca"] as const;
/** The member's address for its workers: loopback, not 127.0.0.1. */
export const LISTEN = "127.0.0.2";
/** The worker package's definition on the Hub: it holds no settings. */
export const WORKERS = "hub-workers";

/** Set by check_live.ts for a run with the Hub serve's debug log. */
export const debug = { hub: false };
/** Every line any command here printed, for the audit. */
export const printed: string[] = [];

export async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    stdin?: string;
    keep?: boolean;
    env?: Record<string, string>;
    clearEnv?: boolean;
  } = {},
) {
  const child = new Deno.Command(command, {
    cwd: options.cwd,
    args,
    env: options.env,
    clearEnv: options.clearEnv,
    signal: AbortSignal.timeout(900000),
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(bytes(options.stdin));
    await writer.close();
  }
  const result = await child.output();
  const out = text(result.stdout);
  const err = text(result.stderr);
  if (options.keep !== false) printed.push(out, err);
  return { success: result.success, code: result.code, out, err };
}

/** The first JSON value swamp printed, after any banner line. */
export function json(out: string) {
  const start = out.search(/^[[{]/m);
  assert(start >= 0, "no JSON in: " + out.slice(0, 2000));
  return JSON.parse(out.slice(start));
}

/**
 * A TCP relay in front of the Hub serve. `down` stops listening, so a
 * connection is refused as it is when a Hub is gone, and drops the ones open.
 */
export class HubRelay {
  #listener?: Deno.Listener;
  #open = new Set<Deno.Conn>();
  /** Go down once this predicate holds, checked every 100 ms. */
  #when?: () => Promise<boolean>;
  #timer?: ReturnType<typeof setInterval>;
  async up() {
    if (this.#listener) return;
    let listener: Deno.Listener | undefined;
    // A port just closed can take a moment to be free again.
    for (let i = 0; !listener; i++) {
      try {
        listener = Deno.listen({ hostname: "127.0.0.1", port: RELAY_PORT });
      } catch (error) {
        if (!(error instanceof Deno.errors.AddrInUse) || i >= 100) throw error;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    this.#listener = listener;
    (async () => {
      for await (const conn of listener) {
        this.#open.add(conn);
        Deno.connect({ hostname: "127.0.0.1", port: HUB_PORT }).then(
          (upstream) => {
            this.#open.add(upstream);
            const done = () => {
              for (const c of [conn, upstream]) {
                this.#open.delete(c);
                try {
                  c.close();
                } catch { /* closed */ }
              }
            };
            Promise.all([
              conn.readable.pipeTo(upstream.writable).catch(() => {}),
              upstream.readable.pipeTo(conn.writable).catch(() => {}),
            ]).finally(done);
          },
          () => {
            this.#open.delete(conn);
            try {
              conn.close();
            } catch { /* closed */ }
          },
        );
      }
    })().catch(() => {});
  }
  down() {
    this.#listener?.close();
    this.#listener = undefined;
    for (const c of this.#open) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    this.#open.clear();
  }
  get isUp() {
    return this.#listener !== undefined;
  }
  /** Go down the first time `when` holds. */
  downWhen(when: () => Promise<boolean>) {
    this.#when = when;
    clearInterval(this.#timer);
    this.#timer = setInterval(async () => {
      if (!this.#when) return;
      if (await this.#when()) {
        this.#when = undefined;
        clearInterval(this.#timer);
        this.down();
      }
    }, 100);
  }
  stop() {
    clearInterval(this.#timer);
    this.#when = undefined;
    this.down();
  }
}

/** The member's systemd, keyed by the row the test points it at. */
function fakeSystemctl(pointer: string) {
  return `#!/bin/sh
cur=$(cat '${pointer}')
units=$cur/units state=$cur/systemd
alive() { p=$(cat "$state/$1.pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null; }
case $1 in
daemon-reload) echo daemon-reload >> "$state/calls"; exit 0 ;;
is-active)
  shift; q=; [ "$1" = --quiet ] && { q=1; shift; }
  if alive "$1"; then [ -n "$q" ] || echo active; exit 0; fi
  [ -n "$q" ] || echo inactive; exit 3 ;;
stop)
  echo "stop $2" >> "$state/calls"
  p=$(cat "$state/$2.pid" 2>/dev/null) || exit 0
  kill "$p" 2>/dev/null
  for i in $(seq 1 60); do alive "$2" || exit 0; sleep 0.3; done
  kill -9 "$p" 2>/dev/null; exit 0 ;;
enable)
  [ "$2" = --now ] || exit 1
  u=$3 f=$units/$3
  echo "enable --now $u" >> "$state/calls"
  alive "$u" && exit 0
  # A test can have this start fail when it is of a build an upgrade just
  # put in place.
  wd=$(sed -n 's/^WorkingDirectory=//p' "$f")
  if [ -f "\${wd%/repo}/swamp.old" ] && [ -f "$cur/no-start-new" ]; then
    rm -f "$cur/no-start-new"; exit 1
  fi
  # A test can have this start fail, once.
  if [ -f "$cur/no-start" ]; then rm -f "$cur/no-start"; exit 1; fi
  wd=$(sed -n 's/^WorkingDirectory=//p' "$f")
  # The join token, kept for the test's secret audit only: the file the
  # audit leaves out, as it leaves out the member's own join file.
  [ -f "\${wd%/repo}/join" ] && cat "\${wd%/repo}/join" >> "$cur/captured-join"
  # A test can have this start hang, once.
  if [ -f "$cur/stall" ]; then rm -f "$cur/stall"; : > "$cur/stalled"; exec sleep 300; fi
  ef=$(sed -n 's/^EnvironmentFile=//p' "$f")
  cmd=$(sed -n 's/^ExecStart=//p' "$f")
  set --
  for e in $(sed -n 's/^Environment=//p' "$f"); do set -- "$@" "$e"; done
  setsid env -i PATH=/usr/bin:/bin "$@" /bin/sh -c '
    echo $$ > "$1"; set -a; . "$2"; set +a; cd "$3"; shift 3; exec "$@"' \\
    sh "$state/$u.pid" "$ef" "$wd" $cmd \\
    < /dev/null > "$state/$u.log" 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10; do alive "$u" && exit 0; sleep 0.2; done
  exit 1 ;;
*) exit 1 ;;
esac
`;
}

/**
 * tar, with one addition: once the member's private directory has the
 * release, its deno cache gets esbuild from the local one (a real member
 * downloads it from npm the first time swamp bundles the smoke behavior).
 */
function fakeTar(cache: string, pointer: string) {
  return `#!/bin/sh
# A test can have the disk fill up while a backup is written, once.
cur=$(cat '${pointer}')
if [ "$1" = -czf ] && [ -f "$cur/disk-full" ]; then
  rm -f "$cur/disk-full"; head -c 4096 /dev/zero > "$2"; exit 2
fi
/usr/bin/tar "$@"; status=$?
case "$1 $2" in
"-tzf "*/release.tar.gz)
  root=\${2%/release.tar.gz}
  if [ -d "$root/home" ] && [ ! -d "$root/home/deno-cache" ]; then
    mkdir -p "$root/home/deno-cache" && chmod 700 "$root/home/deno-cache"
    cp -r '${cache}/dl' '${cache}/npm' "$root/home/deno-cache/" 2>/dev/null
  fi ;;
esac
exit $status
`;
}

/**
 * cat, with one addition: a test can have the connection end while a backup
 * is on its way to the Hub, once. The helper that sends it is killed.
 */
function fakeCat(pointer: string) {
  return `#!/bin/sh
case "$*" in
*"/.backup/archive")
  cur=$(/usr/bin/cat '${pointer}')
  if [ -f "$cur/cut" ]; then
    rm -f "$cur/cut"; /usr/bin/head -c 100000 "$2"; kill -9 "$PPID"; exit 1
  fi ;;
/proc/sys/kernel/random/boot_id)
  # Another answer to the smoke's own measurement than its step had, once.
  cur=$(/usr/bin/cat '${pointer}')
  if [ -f "$cur/bad-smoke" ] &&
    /usr/bin/tr '\\0' ' ' < "/proc/$PPID/cmdline" | grep -q ' measure $'; then
    rm -f "$cur/bad-smoke"; echo 00000000-0000-4000-8000-000000000000; exit 0
  fi ;;
esac
exec /usr/bin/cat "$@"
`;
}

/** The secrets of the run, by name: what the audit looks for. */
export interface Secrets {
  [name: string]: string;
}

export class LiveBench {
  sshd!: Sshd;
  repo!: Repo;
  relay = new HubRelay();
  hubServe?: Serve;
  readonly tls: string;
  readonly adminFile: string;
  readonly pointer: string;
  readonly fake: string;
  readonly signinConfig = Deno.env.get("SWAMP_CONFIG_DIR")!;
  /**
   * Where every worker machine has its own directory: the same path on each
   * machine (the worker layout's), mounted from `<base>/machines/<address>`.
   */
  readonly machinePath: string;
  /** The worker machines' PATH additions: systemd, curl, no useradd. */
  readonly workerFake: string;
  /** Every worker machine, of every row. */
  machines: Sshd[] = [];
  nextAddress = 10;
  secrets: Secrets = {};
  cases = 0;
  #keys: string[] = [];

  constructor(
    readonly base: string,
    readonly archivePath: string,
    /** The archive of the build an upgrade goes to. */
    readonly nextArchive: string,
  ) {
    this.tls = base + "/tls";
    this.adminFile = base + "/hub-admin-token";
    this.pointer = base + "/current-member";
    this.fake = base + "/fakebin";
    this.machinePath = base + "/worker-machine";
    this.workerFake = base + "/worker-fakebin";
  }

  /** The rigs' view of the bench (rigs.ts reads these). */
  get benchView() {
    // deno-lint-ignore no-this-alias
    const self = this;
    return {
      sshd: self.sshd,
      repo: self.repo,
      authorize: (publicKey: string) => self.authorize(publicKey),
      revoke: (publicKey: string) => self.revoke(publicKey),
    } as unknown as Parameters<typeof rigs.nox>[0];
  }

  async authorize(publicKey: string) {
    this.#keys.push(publicKey);
    await this.#allow();
  }
  async revoke(publicKey: string) {
    this.#keys = this.#keys.filter((k) => k.trim() !== publicKey.trim());
    await this.#allow();
  }
  /** Machines that let nobody in, as one that is offline does. */
  #offline = new Set<string>();
  async offline(address: string, on = true) {
    if (on) this.#offline.add(address);
    else this.#offline.delete(address);
    await this.#allow();
  }
  /** The keys the machines take now. */
  get keys() {
    return [...this.#keys];
  }
  async #allow() {
    for (const s of [this.sshd, ...this.machines]) {
      await Deno.writeTextFile(
        s.authorizedKeysFile,
        this.#offline.has(s.address)
          ? ""
          : this.#keys.map((k) => k + "\n").join(""),
      );
    }
  }
  #issued = 0;
  /**
   * A new key, certificate and CA for the members, from a CA of its own, in
   * the Hub's vault: what the operator does before a rotation.
   */
  async newCertificate(from = this.tls + "/new-" + ++this.#issued) {
    if (from !== this.tls) await certificates(from);
    const values = {
      key: await Deno.readTextFile(from + "/member.key"),
      cert: await Deno.readTextFile(from + "/member.pem"),
      // The member trusts the Hub with this file too: its CA stays in it.
      ca: await Deno.readTextFile(from + "/ca.pem") +
        await Deno.readTextFile(this.tls + "/ca.pem"),
    };
    for (const [name, value] of Object.entries(values)) {
      await this.vaultPut("serve-" + name, value);
    }
    return values;
  }
  /** One value into the Hub's vault, through its serve. */
  async vaultPut(key: string, value: string) {
    await this.hub(["vault", "put", VAULT, key, "--yes"], "ok", value);
  }

  /**
   * A worker machine: an sshd at a loopback address of its own, on the
   * member's port, with a machine id of its own and its own directory at
   * {@link machinePath}: `root` (the worker's, seeded with the sandbox's
   * cached sign-in and esbuild, which a real worker would not need),
   * `bin`, `units` and `systemd` (the fake systemctl's state).
   */
  async machine() {
    const address = "127.0.0." + this.nextAddress++;
    const dir = this.base + "/machines/" + address;
    for (const d of ["", "/root", "/root/home", "/bin", "/units", "/systemd"]) {
      await Deno.mkdir(dir + d, { recursive: true, mode: 0o700 });
    }
    await Deno.mkdir(dir + "/root/home/config", { mode: 0o700 });
    for (const f of ["auth.json", "auth_verified.json"]) {
      await Deno.copyFile(
        this.signinConfig + "/" + f,
        dir + "/root/home/config/" + f,
      );
    }
    const cache = Deno.env.get("SWAMP_HOME") + "/deno-cache";
    await Deno.mkdir(dir + "/root/home/deno-cache", { mode: 0o700 });
    for (const d of ["dl", "npm"]) {
      await run("cp", ["-r", cache + "/" + d, dir + "/root/home/deno-cache/"]);
    }
    const machineId = crypto.randomUUID().replaceAll("-", "");
    const m = await Sshd.start(this.base, {
      name: "machine-" + address,
      address,
      port: this.sshd.port,
      machineId,
      binds: [[dir, this.machinePath]],
      config: [
        "SetEnv PATH=" + this.workerFake + ":" + Deno.env.get("PATH"),
      ],
    });
    this.machines.push(m);
    await Deno.writeTextFile(
      m.authorizedKeysFile,
      this.#keys.map((k) => k + "\n").join(""),
    );
    return { sshd: m, dir, machineId };
  }

  static async open(
    base: string,
    archivePath: string,
    nextArchive = archivePath,
  ) {
    const b = new LiveBench(base, archivePath, nextArchive);
    await Deno.mkdir(b.fake);
    await Deno.writeTextFile(b.fake + "/systemctl", fakeSystemctl(b.pointer), {
      mode: 0o755,
    });
    await Deno.writeTextFile(
      b.fake + "/tar",
      fakeTar(Deno.env.get("SWAMP_HOME") + "/deno-cache", b.pointer),
      { mode: 0o755 },
    );
    await Deno.writeTextFile(b.fake + "/cat", fakeCat(b.pointer), {
      mode: 0o755,
    });
    await Deno.writeTextFile(b.pointer, base + "/nobody");
    await Deno.mkdir(b.machinePath, { mode: 0o700 });
    await Deno.mkdir(b.workerFake);
    await Deno.writeTextFile(
      b.workerFake + "/systemctl",
      // A test can have a worker's next start fail, once.
      workerSystemctl(b.machinePath + "/units", b.machinePath + "/systemd")
        .replace(
          "case $1 in\ndaemon-reload)",
          'case $1 in start|restart)\n  if [ -f "$state/no-start" ]; then ' +
            'rm -f "$state/no-start"; stop "$u"; exit 1; fi ;;\nesac\n' +
            "case $1 in\ndaemon-reload)",
        ),
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      b.workerFake + "/curl",
      // The archive its URL names.
      fakeCurl(archivePath, b.machinePath + "/systemd/curl.log").replace(
        "case $url in ",
        "case $url in *" + builds[1].version + "*) cp '" + nextArchive +
          '\' "$out" ;; ',
      ),
      { mode: 0o755 },
    );
    for (const tool of ["useradd", "runuser"]) {
      await Deno.writeTextFile(
        b.workerFake + "/" + tool,
        "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
    }
    b.sshd = await Sshd.start(base, {
      // Not the Hub's own machine: a destroy refuses that one.
      machineId: crypto.randomUUID().replaceAll("-", ""),
      config: ["SetEnv PATH=" + b.fake + ":" + Deno.env.get("PATH")],
    });
    b.#keys.push(...await b.sshd.authorizedKeys());
    const repo = b.repo = await Repo.init(base, "hub");
    await repo.installSsh();
    for (const [pkg, names] of Object.entries(shipped)) {
      await repo.addFiles(
        pkg,
        names.map((n) => here("../../" + pkg + "/" + n)),
      );
    }
    await repo.addFiles(
      "swamp/federation",
      ["federation.ts", "hub_cli.ts"].map((n) => here("../federation/" + n)),
    );
    // The worker package, a dependency of the cluster's.
    await repo.addFiles(
      "swamp/worker",
      [
        "worker.ts",
        "release.ts",
        "adopt_script.ts",
        "worker_script.ts",
        "member_script.ts",
      ].map((n) => here("../worker/" + n)),
    );
    await repo.addFiles("swamp/serve", [
      here("../serve/hub.ts"),
      here("../serve/hub_script.ts"),
      here("../serve/claim_service.ts"),
    ]);
    await repo.define("@ehazlett/swamp/worker", WORKERS, {});
    for (
      const w of [
        "apply",
        "backup",
        "restore",
        "upgrade",
        "rotate",
        "inspect",
        "repair",
        "destroy",
      ]
    ) {
      await Deno.copyFile(
        here("./workflows/cluster-" + w + ".yaml"),
        repo.dir + "/workflows/workflow-cluster-" + w + ".yaml",
      );
    }
    // The Hub: version 2, federation role hub.
    await Deno.writeTextFile(
      repo.dir + "/.swamp/serve.yaml",
      "version: 2\nfederation:\n  role: hub\n  name: " + HUB_NAME + "\n",
    );
    await certificates(b.tls);
    // The Hub's admin token, the operator's: in a 0600 file.
    const mint = await run("swamp", [
      "access",
      "token",
      "mint",
      "admin",
      "--principal",
      "user:admin",
      "--duration",
      "1d",
      "--json",
    ], { cwd: repo.dir });
    assert(mint.success, mint.err.slice(-1000));
    const revealed = await run("swamp", [
      "access",
      "token",
      "reveal",
      "admin",
      "--yes",
      "--json",
    ], { cwd: repo.dir, keep: false });
    const admin = json(revealed.out).token;
    assert(typeof admin === "string" && admin.length > 20);
    b.secrets["hub admin token"] = admin;
    await Deno.writeTextFile(b.adminFile, admin, { mode: 0o600 });
    // The Hub's vault for join tokens.
    const vault = await run("swamp", [
      "vault",
      "create",
      "local_encryption",
      JOINS,
      "--json",
    ], { cwd: repo.dir });
    assert(vault.success, vault.err.slice(-1000));
    // The member's secret files, in the Hub's vault. Sign-in: the shared
    // member token (the key and its sign-in token), here this sandbox's
    // cached sign-in. TLS: a key and certificate for the member's loopback
    // serve, and the CA.
    const auth = JSON.parse(
      await Deno.readTextFile(b.signinConfig + "/auth.json"),
    );
    const proof = JSON.parse(
      await Deno.readTextFile(b.signinConfig + "/auth_verified.json"),
    );
    const b64url = (s: string) =>
      btoa(String.fromCharCode(...bytes(s))).replaceAll("+", "-")
        .replaceAll("/", "_").replace(/=+$/, "");
    const values: Record<typeof files[number], string> = {
      club: auth.apiKey,
      signin: b64url(proof.proof) + "." + proof.signature,
      key: await Deno.readTextFile(b.tls + "/member.key"),
      cert: await Deno.readTextFile(b.tls + "/member.pem"),
      ca: await Deno.readTextFile(b.tls + "/ca.pem"),
    };
    for (const name of files) {
      await repo.putSecret(VAULT, "serve-" + name, values[name]);
    }
    b.secrets.club = values.club;
    b.secrets.signin = values.signin;
    b.secrets.key = values.key;
    // The Hub's own federation behavior: its commands go through the Hub
    // serve, at the address members use, with the admin token.
    await repo.define("@ehazlett/swamp/federation", FEDERATION, {
      server: HUB,
      tokenFile: b.adminFile,
      caCert: b.tls + "/ca.pem",
    });
    return b;
  }

  /** Start the Hub serve (again), and the relay in front of it. */
  async startHub() {
    const child = new Deno.Command("swamp", {
      cwd: this.repo.dir,
      args: [
        "serve",
        "--port",
        String(HUB_PORT),
        "--host",
        "127.0.0.1",
        "--no-schedule",
        ...debug.hub ? ["--log-level", "debug"] : [],
        "--auth-mode",
        "token",
        "--admins",
        "user:admin",
        "--cert-file",
        this.tls + "/hub.pem",
        "--key-file",
        this.tls + "/hub.key",
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    await logTo(child, this.base + "/hub.log");
    this.hubServe = new Serve(child);
    await waitReady(HUB_DIRECT, this.tls + "/ca.pem");
    await this.relay.up();
  }

  /** Stop the Hub serve: SIGKILL when `kill`, as a crash would. */
  async stopHub(kill = false) {
    const serve = this.hubServe;
    this.hubServe = undefined;
    if (!serve) return;
    if (kill) {
      try {
        serve.child.kill("SIGKILL");
      } catch { /* gone */ }
      await serve.child.status;
    } else await serve.stop();
  }

  /** `swamp <args>` against the Hub serve, as its admin. */
  hub(args: string[], expect: "ok" | "any" = "ok", stdin?: string) {
    return run("swamp", [
      ...args,
      "--server",
      HUB_DIRECT,
      "--ca-cert",
      this.tls + "/ca.pem",
      "--token-file",
      this.adminFile,
      "--json",
    ], { cwd: this.base, stdin }).then((r) => {
      if (expect === "ok" && !r.success) {
        throw new Error(
          "swamp " + args.slice(0, 4).join(" ") + " via the Hub exited " +
            r.code + "\n" + r.out.slice(-3000) + r.err.slice(-3000),
        );
      }
      return r;
    });
  }

  async close() {
    this.relay.stop();
    await this.stopHub().catch(() => {});
    await this.sshd?.stop().catch(() => {});
    for (const m of this.machines) await m.stop().catch(() => {});
  }
}

/** One row's cluster: its provider, its member, its state directory. */
export class LiveCase {
  readonly dir: string;
  readonly root: string;
  readonly memberDir: string;
  readonly memberRoot: string;
  readonly helper: string;
  readonly member: string;
  readonly cluster: string;
  vmName = "";
  rig!: ProviderRig;
  /** Worker machines by machine name; their directories and ids by address. */
  readonly workerMachines = new Map<string, Sshd>();
  readonly machineDirs: Record<string, string> = {};
  readonly machineIds: Record<string, string> = {};

  private constructor(readonly bench: LiveBench, readonly n: number) {
    this.dir = bench.base + "/case-" + n;
    this.root = this.dir + "/controller";
    this.memberDir = bench.base + "/members/case-" + n;
    this.memberRoot = this.memberDir + "/root";
    this.helper = this.memberDir + "/libexec/swamp-serve-helper";
    this.member = "m" + n;
    this.cluster = "cluster-" + n;
  }

  /** Set up before the Hub serve starts: it loads definitions at start. */
  static async open(bench: LiveBench, workers?: Acceptance["workers"]) {
    const c = new LiveCase(bench, ++bench.cases);
    await Deno.mkdir(c.dir, { mode: 0o700 });
    for (const d of ["", "/units", "/systemd", "/libexec"]) {
      await Deno.mkdir(c.memberDir + d, { recursive: true, mode: 0o700 });
    }
    const environment = { environment: "sandbox", cluster: "live-" + c.n };
    c.vmName = await machineName(serveIdentity(environment));
    for (const pool of workers?.pools ?? []) {
      for (let ordinal = 0; ordinal < pool.replicas; ordinal++) {
        const vmName = await machineName(
          workerIdentity(environment, pool.name, ordinal),
        );
        const m = await bench.machine();
        c.workerMachines.set(vmName, m.sshd);
        c.machineDirs[m.sshd.address] = m.dir;
        c.machineIds[m.sshd.address] = m.machineId;
      }
    }
    c.rig = await rigs.nox(bench.benchView, {
      n: c.n,
      dir: c.dir,
      vmName: c.vmName,
      memberDir: c.memberDir,
      workers: c.workerMachines,
      // A key change tries the login of a machine that is offline three times,
      // with 4 s of waits between them.
      deadlineMs: 30000,
    });
    const workflow = await Deno.readFile(
      here("../serve/workflows/serve-smoke.yaml"),
    );
    const behavior = await Deno.readFile(here("../serve/measure.ts"));
    const placedWorkflow = await Deno.readFile(
      here("../serve/workflows/serve-smoke-placed.yaml"),
    );
    const { name: poolClass, ...poolSize } = c.rig.poolClass;
    await initialize(c.root, {
      live: true,
      desired: {
        name: environment.environment,
        provider: c.rig.key,
        swampProfile: "stable",
        clusters: [{
          name: environment.cluster,
          serve: { execution: workers?.execution ?? "local", ...c.rig.serve },
          workerPools: (workers?.pools ?? []).map((p) => ({
            ...p,
            sizeClass: poolClass,
          })),
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: { [c.rig.key]: c.rig.entry },
        ...workers ? { sizeClasses: { [poolClass]: poolSize } } : {},
      },
      ...workers
        ? {
          workers: {
            behavior: WORKERS,
            // The same paths on every machine: each its own directory.
            layout: {
              root: bench.machinePath + "/root",
              owner: bench.sshd.user,
              binary: bench.machinePath + "/bin/swamp",
              unit: "swamp-worker",
              unitDir: bench.machinePath + "/units",
            },
          },
          placedWorkflowHash: await digest(placedWorkflow),
          listen: LISTEN,
        }
        : {},
      hub: HUB,
      hubName: HUB_NAME,
      member: c.member,
      layout: {
        root: c.memberRoot,
        owner: bench.sshd.user,
        helper: c.helper,
        units: c.memberDir + "/units",
      },
      sources: Object.fromEntries(
        files.map((name) => [name, { vault: VAULT, key: "serve-" + name }]),
      ) as Record<typeof files[number], { vault: string; key: string }>,
      federation: { behavior: FEDERATION, vault: JOINS },
      serviceRevision: await digest(bytes("live fixture")),
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
    }, { workflow, behavior, ...workers ? { placedWorkflow } : {} });
    await bench.repo.define("@ehazlett/swamp/cluster", c.cluster, {
      stateDir: c.root,
    });
    return c;
  }

  /** Point the member's systemd at this row, and give the controller the release. */
  async begin() {
    await Deno.writeTextFile(this.bench.pointer, this.memberDir);
    // The pinned release, where the live setting keeps it. A Hub with no
    // copy downloads it once; the sandbox has no network.
    const data = await Deno.readFile(this.bench.archivePath);
    await Deno.writeFile(releaseFile(this.root), data, { mode: 0o600 });
    this.nextFile = releaseFile(this.root, builds[1].version);
  }
  nextFile = "";
  /** The archive an upgrade goes to, or other bytes of its size. */
  async giveNext(whole = true) {
    const data = await Deno.readFile(this.bench.nextArchive);
    if (!whole) data[data.length >> 1] ^= 1;
    await Deno.writeFile(this.nextFile, data, { mode: 0o600 });
  }
  /** The operator's change of the `stable` profile. */
  async profile(stable: string) {
    const file = async (name: string) =>
      JSON.parse(await Deno.readTextFile(this.root + "/" + name + ".json"));
    const payload = (name: string) => Deno.readFile(this.root + "/" + name);
    const config = await file("config");
    await reconfigure(this.root, {
      ...config,
      desired: await file("desired"),
      operator: { ...await file("operator"), profiles: { stable } },
    }, {
      workflow: await payload("workflow"),
      behavior: await payload("behavior"),
      ...config.placedWorkflowHash
        ? { placedWorkflow: await payload("placed-workflow") }
        : {},
    });
  }
  /** The digests of the binaries that are there: the serve's, the workers'. */
  async binaries() {
    const of = (path: string) => Deno.readFile(path).then(digest, () => "none");
    const all = [await of(this.memberRoot + "/swamp")];
    for (const dir of Object.values(this.machineDirs)) {
      all.push(await of(dir + "/bin/swamp"));
    }
    return all.map((d) =>
      builds.find((b) => b.binary === d)?.version ?? "none"
    );
  }

  /** The member serve this row started, stopped; the large files gone. */
  async end() {
    const pid = await Deno.readTextFile(
      this.memberDir + "/systemd/swamp-serve.service.pid",
    ).catch(() => "");
    if (pid.trim()) {
      try {
        Deno.kill(Number(pid.trim()), "SIGTERM");
      } catch { /* gone */ }
    }
    await new Promise((r) => setTimeout(r, 500));
    for (
      const path of [
        releaseFile(this.root),
        releaseFile(this.root, builds[1].version),
        this.memberRoot + "/swamp",
        this.memberRoot + "/swamp.new",
        this.memberRoot + "/swamp.old",
        this.memberRoot + "/release.tar.gz",
        this.memberRoot + "/release.0",
        this.memberRoot + "/release.1",
      ]
    ) await Deno.remove(path).catch(() => {});
    // Its workers stopped, their binaries gone.
    for (const dir of Object.values(this.machineDirs)) {
      const pid = await Deno.readTextFile(
        dir + "/systemd/swamp-worker.pid",
      ).catch(() => "");
      if (pid.trim()) {
        try {
          Deno.kill(Number(pid.trim()), "SIGTERM");
        } catch { /* gone */ }
      }
      await Deno.remove(dir + "/bin/swamp").catch(() => {});
    }
    await this.rig.close().catch(() => {});
  }

  /** A worker's machine directory, by worker name, from the journal. */
  async workerDir(name: string) {
    const journal = JSON.parse(
      await Deno.readTextFile(this.root + "/controller.json"),
    ).data;
    const address = journal.workers?.[name]?.target?.address;
    assert(address && this.machineDirs[address], "no machine for " + name);
    return this.machineDirs[address];
  }
  /** How often each worker's unit was started, by worker name. */
  async workerStarts(name: string) {
    const dir = await this.workerDir(name);
    return Number(
      (await Deno.readTextFile(dir + "/systemd/swamp-worker.starts").catch(
        () => "0",
      )).trim(),
    );
  }
  /**
   * For a failed row: each worker's log and each placed run as the member
   * has it. The caller's audit holds the result to every secret.
   */
  async diagnose() {
    const out: string[] = [];
    for (const [address, dir] of Object.entries(this.machineDirs)) {
      const log = await Deno.readTextFile(dir + "/systemd/swamp-worker.log")
        .catch(() => "(no log)");
      out.push("--- worker " + address + "\n" + log.slice(-1500));
    }
    const journal = JSON.parse(
      await Deno.readTextFile(this.root + "/controller.json").catch(() => "{}"),
    ).data ?? {};
    const runs = [
      ...(journal.attempt?.placements ?? []).map((p: {
        runId: string | null;
      }) => p.runId),
    ].filter(Boolean);
    for (const id of runs) {
      const r = await this.memberCli(["workflow", "history", "get", id]);
      out.push("--- run " + id + "\n" + (r.out + r.err).slice(-2500));
    }
    return out.join("\n");
  }

  /** A worker's two token files, as delivered. */
  async workerTokens(name: string) {
    const dir = await this.workerDir(name);
    return {
      token: await Deno.readTextFile(dir + "/root/secrets/token"),
      server: await Deno.readTextFile(dir + "/root/secrets/server-token"),
    };
  }

  /** One fault of the member's own tools: see the fakes above. */
  arm(fault: "no-start" | "disk-full" | "cut" | "no-start-new" | "bad-smoke") {
    return Deno.writeTextFile(this.memberDir + "/" + fault, "");
  }
  /** The member's machine, gone: its serve stopped, nothing of it left. */
  async lose() {
    await run("pkill", ["-KILL", "-f", "^" + this.memberRoot + "/swamp "]);
    for (const d of ["root", "units", "systemd", "libexec"]) {
      await Deno.remove(this.memberDir + "/" + d, { recursive: true });
      if (d !== "root") {
        await Deno.mkdir(this.memberDir + "/" + d, { mode: 0o700 });
      }
    }
  }
  /** Whether the member's swamp has this run, by ID. */
  async hasRun(id: string) {
    const r = await this.memberCli(["workflow", "history", "get", id]);
    if (r.success) return true;
    // It looks up the grants of a run's workflow: a run it does not have is
    // under its own ID, which no grant names.
    assert(
      (r.out + r.err).includes("does not have 'read' on workflow:" + id),
      r.out + r.err,
    );
    return false;
  }
  /** What systemd was asked for, in order. */
  async systemd(): Promise<string[]> {
    return (await Deno.readTextFile(this.memberDir + "/systemd/calls").catch(
      () => "",
    )).split("\n").filter(Boolean);
  }
  /** The join tokens the member was given, as its systemd saw them. */
  async joinTokens(): Promise<string[]> {
    return (await Deno.readTextFile(this.memberDir + "/captured-join").catch(
      () => "",
    )).split("\n").filter(Boolean);
  }
  /** The member, as the Hub lists it, or null. */
  async hubMember() {
    const r = await this.bench.hub(
      ["serve", "member", "get", this.member],
      "any",
    );
    if (!r.success) {
      assert.match(r.out + r.err, /not_found|No member/);
      return null;
    }
    return json(r.out).member as {
      memberId: string;
      status: string;
      fingerprint: Record<string, unknown>;
      live?: { instances: { instanceId: string }[] };
    };
  }
  /** Every join token the Hub has for this member, in any state. */
  async hubTokens() {
    const r = await this.bench.hub(["serve", "member", "token", "list"]);
    return (json(r.out).tokens as { memberName: string; state: string }[])
      .filter((t) => t.memberName === this.member);
  }
  /** Whether the Hub's join-token vault key for this member exists. */
  async joinKeyHeld() {
    const r = await run("swamp", ["vault", "list-keys", JOINS, "--json"], {
      cwd: this.bench.repo.dir,
    });
    assert(r.success, r.err.slice(-500));
    return (json(r.out).secretKeys as string[]).includes(joinKey(this.member));
  }
  /** The federation behavior's record of this member's token. */
  async tokenRecord() {
    const r = await run("swamp", [
      "data",
      "query",
      'model("' + FEDERATION + '") && name == "token-' + this.member + '"',
      "--select",
      "content",
      "--json",
    ], { cwd: this.bench.repo.dir });
    assert(r.success, r.err.slice(-500));
    return (json(r.out).results?.[0] ?? null) as Record<string, unknown> | null;
  }
  /** The member's own swamp, as its account, against its own serve. */
  async memberSwamp(args: string[], token?: "admin") {
    const r = await this.memberCli(args, token);
    assert(r.success, r.out.slice(-2000) + r.err.slice(-2000));
    return json(r.out);
  }
  /** The same, whatever it answers. */
  async memberCli(args: string[], token: "access" | "admin" = "access") {
    const root = this.memberRoot;
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: root,
      SWAMP_HOME: root + "/home",
      SWAMP_CONFIG_DIR: root + "/config",
      TMPDIR: root + "/tmp",
      SWAMP_API_KEY_FILE: root + "/club",
      SWAMP_NO_TELEMETRY: "1",
      SWAMP_NO_INBOX_NOTICE: "1",
    };
    const signin = (await Deno.readTextFile(root + "/signin")).trim();
    const [name, ...value] = signin.split("=");
    const r = await run(root + "/swamp", [
      ...args,
      "--server",
      "https://localhost:9443",
      "--ca-cert",
      root + "/ca",
      "--token-file",
      root + "/" + token,
      "--json",
    ], {
      cwd: root + "/repo",
      env: { ...env, [name]: value.join("=") },
      clearEnv: true,
    });
    return r;
  }
}
