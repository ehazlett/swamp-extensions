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
 * - **the provider**: `@ehazlett/provider/nox` over the fake Nox API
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
import { certificates, Serve, waitReady } from "../serve/check_member.ts";
import { bytes, digest, release } from "../serve/state.ts";
import { shipped } from "./fixture.ts";
import { type ProviderRig, rigs } from "./rigs.ts";
import { initialize, joinKey, releaseFile } from "./setup.ts";
import { serveIdentity } from "./validation.ts";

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
enable)
  [ "$2" = --now ] || exit 1
  u=$3 f=$units/$3
  echo "enable --now $u" >> "$state/calls"
  alive "$u" && exit 0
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
function fakeTar(cache: string) {
  return `#!/bin/sh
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
  secrets: Secrets = {};
  cases = 0;
  #keys: string[] = [];

  constructor(readonly base: string, readonly archivePath: string) {
    this.tls = base + "/tls";
    this.adminFile = base + "/hub-admin-token";
    this.pointer = base + "/current-member";
    this.fake = base + "/fakebin";
  }

  /** The rigs' view of the bench (rigs.ts reads these). */
  get benchView() {
    // deno-lint-ignore no-this-alias
    const self = this;
    return {
      sshd: self.sshd,
      repo: self.repo,
      authorize: (publicKey: string) => self.authorize(publicKey),
    } as unknown as Parameters<typeof rigs.nox>[0];
  }

  async authorize(publicKey: string) {
    this.#keys.push(publicKey);
    await Deno.writeTextFile(
      this.sshd.authorizedKeysFile,
      this.#keys.map((k) => k + "\n").join(""),
    );
  }

  static async open(base: string, archivePath: string) {
    const b = new LiveBench(base, archivePath);
    await Deno.mkdir(b.fake);
    await Deno.writeTextFile(b.fake + "/systemctl", fakeSystemctl(b.pointer), {
      mode: 0o755,
    });
    await Deno.writeTextFile(
      b.fake + "/tar",
      fakeTar(Deno.env.get("SWAMP_HOME") + "/deno-cache"),
      { mode: 0o755 },
    );
    await Deno.writeTextFile(b.pointer, base + "/nobody");
    b.sshd = await Sshd.start(base, {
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
    await Deno.copyFile(
      here("./workflows/cluster-apply.yaml"),
      repo.dir + "/workflows/workflow-cluster-apply.yaml",
    );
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
    const log = await Deno.open(this.base + "/hub.log", {
      write: true,
      create: true,
      append: true,
    });
    const child = new Deno.Command("swamp", {
      cwd: this.repo.dir,
      args: [
        "serve",
        "--port",
        String(HUB_PORT),
        "--host",
        "127.0.0.1",
        "--no-schedule",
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
    child.stdout.pipeTo(log.writable, { preventClose: true }).catch(() => {});
    child.stderr.pipeTo(log.writable).catch(() => {});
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
  hub(args: string[], expect: "ok" | "any" = "ok") {
    return run("swamp", [
      ...args,
      "--server",
      HUB_DIRECT,
      "--ca-cert",
      this.tls + "/ca.pem",
      "--token-file",
      this.adminFile,
      "--json",
    ], { cwd: this.base }).then((r) => {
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
  static async open(bench: LiveBench) {
    const c = new LiveCase(bench, ++bench.cases);
    await Deno.mkdir(c.dir, { mode: 0o700 });
    for (const d of ["", "/units", "/systemd", "/libexec"]) {
      await Deno.mkdir(c.memberDir + d, { recursive: true, mode: 0o700 });
    }
    const environment = { environment: "sandbox", cluster: "live-" + c.n };
    c.vmName = await machineName(serveIdentity(environment));
    c.rig = await rigs.nox(bench.benchView, {
      n: c.n,
      dir: c.dir,
      vmName: c.vmName,
      memberDir: c.memberDir,
    });
    const workflow = await Deno.readFile(
      here("../serve/workflows/serve-smoke.yaml"),
    );
    const behavior = await Deno.readFile(here("../serve/measure.ts"));
    await initialize(c.root, {
      live: true,
      desired: {
        name: environment.environment,
        provider: c.rig.key,
        swampProfile: "stable",
        clusters: [{
          name: environment.cluster,
          serve: { execution: "local", ...c.rig.serve },
          workerPools: [],
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: { [c.rig.key]: c.rig.entry },
      },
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
    }, { workflow, behavior });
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
        this.memberRoot + "/swamp",
        this.memberRoot + "/release.tar.gz",
        this.memberRoot + "/release.0",
        this.memberRoot + "/release.1",
      ]
    ) await Deno.remove(path).catch(() => {});
    await this.rig.close().catch(() => {});
  }

  /** What the member's systemd was asked for, in order. */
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
  async memberSwamp(args: string[]) {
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
      root + "/access",
      "--json",
    ], {
      cwd: root + "/repo",
      env: { ...env, [name]: value.join("=") },
      clearEnv: true,
    });
    assert(r.success, r.out.slice(-2000) + r.err.slice(-2000));
    return json(r.out);
  }
}
