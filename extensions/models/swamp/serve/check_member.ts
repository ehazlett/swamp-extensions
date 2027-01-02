/**
 * The offline check of the real member helper, under the live setting.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_member.ts <release archive>
 *
 * Inside the harness sandbox (bubblewrap: no network but its own loopback)
 * it bootstraps one real member through `bootstrap()`:
 *
 * - the member is the harness sshd's login user, reached through the pinned
 *   `@swamp/ssh` inside a scratch swamp repo (relay.ts), with the helper of
 *   member_helper.ts, which bootstrap installs itself;
 * - the release is the real pinned archive (100 MB, two pieces), checked by
 *   its digests, and the member runs the real swamp from it;
 * - a real Hub serve over HTTPS (its own CA) mints the join token through
 *   the swamp CLI; the member serve runs with TLS and token auth, local
 *   execution, and joins it;
 * - the smoke workflow runs on the member through `swamp … --server
 *   https://localhost:9443`, and the cluster's own verifier (cluster/smoke.ts)
 *   reads it back by run ID and compares an independent measurement.
 *
 * What the sandbox cannot be, and stands in for:
 *
 * - systemd: `systemctl` is a fake on the login user's PATH that starts the
 *   unit's ExecStart with the unit's environment and environment file;
 * - root: the login user is the service account, so no `runuser`/`useradd`;
 * - the member's one download of esbuild from npm, which swamp needs the
 *   first time it bundles the smoke behavior: the test copies it from the
 *   local deno cache into the member's `SWAMP_HOME` before that step.
 *
 * Then a second bootstrap changes nothing, a helper that is not ours is
 * refused before anything is written, and the secret audit reads every file
 * the run left outside the member's private directory and every line
 * printed, for each secret: the join token, the access token, the Swamp Club
 * key and sign-in token, the member's TLS key and the Hub's admin token.
 *
 * It prints one JSON line per step and one evidence line. member_test.ts runs
 * it.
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
import { executeSmoke } from "../cluster/smoke.ts";
import { harnessDelivery } from "./lab.ts";
import { Relay } from "./relay.ts";
import {
  type Context as FedContext,
  forgetToken,
  getMember,
  listMembers,
  listTokens,
  mintToken,
  revokeToken,
} from "../federation/federation.ts";
import {
  bootstrap,
  boundMember,
  checkCertificate,
  compareMember,
  exchangeBack,
  exchangeDone,
  exchangeFiles,
  federationHub,
  initializeSimulation,
  lookAtMember,
  MendError,
  mendMember,
  type Remote,
  type Runtime,
  type Settings,
  Unavailable,
} from "./serve.ts";
import { helperPayload } from "./member_helper.ts";
import {
  buildOf,
  buildUrl,
  bytes,
  digest,
  type Layout,
  release,
} from "./state.ts";

const here = (file: string) => new URL(file, import.meta.url);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const HUB_PORT = 18471;
const HUB = "https://localhost:" + HUB_PORT;
const HUB_NAME = "test-hub";
/** The member's worker-facing address in the sandbox, where only lo is. */
const LISTEN = "127.0.0.2";
const POOL = { pool: "smoke" };
const MEMBER = "m1";
const VAULT = "default";
const fedMethods = {
  mintToken,
  listTokens,
  revokeToken,
  forgetToken,
  getMember,
  listMembers,
};

export interface Step {
  step: string;
  ok: boolean;
  ms: number;
  error?: string;
}
export interface Evidence {
  evidence: true;
  simulated: boolean;
  version: string | null;
  memberId: string | null;
  instanceId: string | null;
  runId: string;
  smoke: "verified";
  measurement: "matches";
  hubFingerprint: { tls: boolean; authMode: string; remoteOnly: boolean };
  sshCalls: { first: number; repeat: number };
  secrets: string[];
  files: number;
}

/** Every line any command here printed, for the audit. */
const transcript: string[] = [];
/** What the helper answered, in order: for a failure's message. */
const trace: string[] = [];

async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    stdin?: string;
    keep?: boolean;
    timeoutMs?: number;
  } = {},
) {
  const child = new Deno.Command(command, {
    cwd: options.cwd,
    args,
    signal: AbortSignal.timeout(options.timeoutMs ?? 300000),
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
  if (options.keep !== false) transcript.push(out, err);
  return { success: result.success, out, err };
}

/** The first JSON value swamp printed, after any banner line. */
function json(out: string) {
  const start = out.search(/^[[{]/m);
  assert(start >= 0, "no JSON in: " + out.slice(0, 500));
  const lines = out.slice(start).split("\n");
  const end = lines.findIndex((l, i) => i > 0 && /^[\]}]$/.test(l));
  return JSON.parse(
    lines.slice(0, end < 0 ? 1 : end + 1).join("\n"),
  );
}

async function openssl(args: string[]) {
  const r = await run("openssl", args);
  assert(r.success, "openssl " + args[0] + " failed: " + r.err.slice(-500));
}

/** A CA and two leaf certificates for localhost. */
export async function certificates(dir: string) {
  await Deno.mkdir(dir, { mode: 0o700 });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  await openssl([
    "req",
    "-x509",
    ...key,
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=serve-test-ca",
    "-keyout",
    dir + "/ca.key",
    "-out",
    dir + "/ca.pem",
  ]);
  await Deno.writeTextFile(
    dir + "/ext",
    // 127.0.0.2 stands in for the member's provider network address.
    "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:" + LISTEN + "\n",
  );
  for (const name of ["hub", "member"]) {
    await openssl([
      "req",
      ...key,
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-keyout",
      dir + "/" + name + ".key",
      "-out",
      dir + "/" + name + ".csr",
    ]);
    await openssl([
      "x509",
      "-req",
      "-in",
      dir + "/" + name + ".csr",
      "-CA",
      dir + "/ca.pem",
      "-CAkey",
      dir + "/ca.key",
      "-CAcreateserial",
      "-days",
      "2",
      "-extfile",
      dir + "/ext",
      "-out",
      dir + "/" + name + ".pem",
    ]);
  }
}

/**
 * systemd's part, for the sandbox: `daemon-reload`, `is-active [--quiet]`,
 * and `enable --now`, which starts the unit's ExecStart in its working
 * directory with only the unit's Environment= and EnvironmentFile=.
 */
function fakeSystemctl(units: string, state: string) {
  return `#!/bin/sh
units='${units}' state='${state}'
alive() { p=$(cat "$state/$1.pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null; }
case $1 in
daemon-reload) echo daemon-reload >> "$state/calls"; exit 0 ;;
stop|restart)
  echo "$1 $2" >> "$state/calls"
  p=$(cat "$state/$2.pid" 2>/dev/null) || exit 0
  kill "$p" 2>/dev/null
  for i in $(seq 1 60); do alive "$2" || break; sleep 0.3; done
  alive "$2" && kill -9 "$p" 2>/dev/null
  [ "$1" = restart ] || exit 0
  exec "$0" start "$2" ;;
is-active)
  shift; q=; [ "$1" = --quiet ] && { q=1; shift; }
  if alive "$1"; then [ -n "$q" ] || echo active; exit 0; fi
  [ -n "$q" ] || echo inactive; exit 3 ;;
enable|start)
  if [ "$1" = enable ]; then
    [ "$2" = --now ] || exit 1
    u=$3; echo "enable --now $u" >> "$state/calls"
  else u=$2; fi
  f=$units/$u
  alive "$u" && exit 0
  wd=$(sed -n 's/^WorkingDirectory=//p' "$f")
  ef=$(sed -n 's/^EnvironmentFile=//p' "$f")
  cmd=$(sed -n 's/^ExecStart=//p' "$f")
  # A fault of the tests: no start with this certificate.
  cert=$(echo "$cmd" | sed -n 's/.*--cert-file \\([^ ]*\\).*/\\1/p')
  if cmp -s "$state/refused-cert" "$cert"; then exit 1; fi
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
 * Drain a child's standard output and error into one log file, each through
 * its own handle: a stream takes one writer only, and an undrained pipe stops
 * the child once it is full.
 */
export async function logTo(child: Deno.ChildProcess, path: string) {
  const open = () =>
    Deno.open(path, { write: true, create: true, append: true });
  const [out, err] = [await open(), await open()];
  child.stdout.pipeTo(out.writable).catch(() => {});
  child.stderr.pipeTo(err.writable).catch(() => {});
}

export class Serve {
  constructor(readonly child: Deno.ChildProcess) {}
  async stop() {
    try {
      this.child.kill("SIGTERM");
    } catch { /* gone */ }
    await this.child.status;
  }
}

export async function waitReady(url: string, ca: string) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const r = await run("curl", ["-fsS", "--cacert", ca, url + "/ready"], {
      keep: false,
    });
    if (r.success) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(url + " never became ready");
}

/**
 * `sudo` for the sandbox, which has no root: it takes `-n --` the way
 * `@swamp/ssh` and delivery call it, logs the program, and runs it as the
 * same user.
 */
function fakeSudo(log: string) {
  return `#!/bin/sh
[ "$1" = -n ] || exit 1; shift
[ "$1" = -- ] || exit 1; shift
printf '%s\\n' "$1" >> '${log}'
exec "$@"
`;
}

async function check(
  archivePath: string,
  sudo: boolean,
  renew: boolean,
  remote: boolean,
) {
  const base = Deno.env.get("TMPDIR")!;
  const steps: Step[] = [];
  const audit = new Audit();
  const step = async (name: string, fn: () => Promise<void>) => {
    const started = performance.now();
    const s: Step = { step: name, ok: true, ms: 0 };
    try {
      await fn();
    } catch (error) {
      s.ok = false;
      s.error = String((error as Error)?.stack ?? error).slice(0, 100000);
      const hit = audit.find(s.error);
      if (hit) s.error = "a secret (" + hit.secret + ") is in the failure";
    }
    s.ms = Math.round(performance.now() - started);
    steps.push(s);
    console.log(JSON.stringify(s));
    if (!s.ok) throw new Error("step failed: " + name);
  };

  const tls = base + "/tls";
  const hubDir = base + "/hub";
  const adminFile = base + "/hub-admin-token";
  const member = base + "/member";
  const fake = base + "/fakebin";
  const units = member + "/units";
  const sudoLog = member + "/sudo.log";
  const layout: Layout = {
    root: member + "/root",
    owner: "",
    helper: member + "/libexec/swamp-serve-helper",
    units,
    ...sudo ? { sudo: true as const } : {},
  };
  let hubServe: Serve | undefined;
  // The Hub serve. Started again after a test stopped it.
  const startHub = async () => {
    const child = new Deno.Command("swamp", {
      cwd: hubDir,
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
        tls + "/hub.pem",
        "--key-file",
        tls + "/hub.key",
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    await logTo(child, base + "/hub.log");
    hubServe = new Serve(child);
    await waitReady(HUB, tls + "/ca.pem");
  };
  let sshd: Sshd | undefined;
  let relay: Relay | undefined;
  let evidence: Evidence | undefined;
  const printed: string[] = [];

  try {
    let repo!: Repo;
    let target!: ReturnType<typeof sshTarget.parse>;
    let keyFile = "";
    await step("sandbox: sshd, scratch repo, pinned @swamp/ssh", async () => {
      await Deno.mkdir(fake);
      await Deno.mkdir(member);
      await Deno.mkdir(units);
      await Deno.mkdir(member + "/systemd");
      await Deno.writeTextFile(
        fake + "/systemctl",
        fakeSystemctl(units, member + "/systemd"),
        { mode: 0o755 },
      );
      if (sudo) {
        await Deno.writeTextFile(fake + "/sudo", fakeSudo(sudoLog), {
          mode: 0o755,
        });
      }
      sshd = await Sshd.start(base, {
        config: ["SetEnv PATH=" + fake + ":" + Deno.env.get("PATH")],
      });
      layout.owner = sshd.user;
      repo = await Repo.init(base);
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
          "install.ts",
          "federation.ts",
          "member_helper.ts",
          "member_helper_previous.ts",
          "publish.ts",
          "runtime.ts",
          "backup.ts",
          "seal.ts",
          "repair.ts",
          "upgrade.ts",
          "exchange.ts",
          "serve.ts",
          "measure.ts",
          "lab.ts",
          "lab_behavior.ts",
          "relay.ts",
        ].map(here),
      );
      const key = await sshd.authorize();
      await repo.putSecret(VAULT, "member-key", key.privateKey);
      keyFile = sshd.dir + "/user_key_0";
      await repo.define("@swamp/ssh", "members", {
        name: "members",
        identityContentMode: "agent",
        transport: {
          kind: "ssh",
          user: sshd.user,
          port: sshd.port,
          identitiesOnly: true,
          identityContent: "${{ vault.get('" + VAULT + "', 'member-key') }}",
          hostKeys: [sshd.hostKey],
        },
        hosts: [{ name: "member", address: sshd.address }],
      });
      target = sshTarget.parse({
        address: sshd.address,
        port: sshd.port,
        user: sshd.user,
        hostKey: sshd.hostKey,
        hostKeyFingerprint: sshd.hostKeyFingerprint,
        key: { vault: VAULT, key: "member-key" },
        fleet: "members",
        host: "member",
      });
      await repo.swamp(["behavior", "create", "@test/serve-lab", "lab"]);
      relay = new Relay(base, async (url) => {
        const r = await run("swamp", [
          "behavior",
          "run",
          "lab",
          "relay",
          "--input",
          "url=" + url,
          "--json",
          // A run takes calls for RELAY_AGE_MS; its last may be a long copy.
        ], { cwd: repo.dir, timeoutMs: 900000 });
        printed.push(r.out, r.err);
        return r.out;
      });
    });

    await step("a real Hub serve over HTTPS, its own CA", async () => {
      await certificates(tls);
      const r = await run("swamp", ["repo", "init", "hub", "--tool", "none"], {
        cwd: base,
      });
      assert(r.success, r.err.slice(-1000));
      await Deno.writeTextFile(
        hubDir + "/.swamp/serve.yaml",
        "version: 2\nfederation:\n  role: hub\n  name: " + HUB_NAME + "\n",
      );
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
      ], { cwd: hubDir });
      assert(mint.success, mint.err.slice(-1000));
      const revealed = await run("swamp", [
        "access",
        "token",
        "reveal",
        "admin",
        "--yes",
        "--json",
      ], { cwd: hubDir, keep: false });
      const token = json(revealed.out).token;
      assert(typeof token === "string" && token.length > 20);
      audit.add("hub admin token", token);
      await Deno.writeTextFile(adminFile, token, { mode: 0o600 });
      await startHub();
    });

    // The Hub, as the cluster's Hub side reaches it: swamp's own
    // `serve member` commands through the Hub serve, with its admin token.
    const viaHub = (args: string[], keep = true) =>
      run("swamp", [
        "serve",
        "member",
        ...args,
        "--server",
        HUB,
        "--ca-cert",
        tls + "/ca.pem",
        "--token-file",
        adminFile,
        "--json",
      ], { cwd: base, keep });
    // The live Hub: the federation package's own methods, run here against
    // the Hub serve with its admin token, with a vault of the test's. The
    // join token goes from the mint into that vault and from there into the
    // member's join file: the test reads it only to look for it afterwards.
    const vault = new Map<string, string>();
    let joinTokens = 0;
    const records = new Map<string, Record<string, unknown>>();
    const fedContext: FedContext = {
      repoDir: base,
      globalArgs: {
        server: HUB,
        tokenFile: adminFile,
        caCert: tls + "/ca.pem",
      },
      vaultService: {
        getVaultNames: () => [VAULT],
        get: (v, k) => {
          const value = vault.get(v + "/" + k);
          return value === undefined
            ? Promise.reject(new Error("missing"))
            : Promise.resolve(value);
        },
        put: (v, k, value) => {
          vault.set(v + "/" + k, value);
          audit.add("join token " + ++joinTokens, value);
          return Promise.resolve();
        },
        delete: (v, k) => {
          vault.delete(v + "/" + k);
          return Promise.resolve();
        },
        supportsDelete: () => true,
      },
      writeResource: (_spec, name, data) => {
        records.set(name, data);
        return Promise.resolve({ name });
      },
      readResource: (name) => Promise.resolve(records.get(name) ?? null),
    };
    const fedCalls: string[] = [];
    const fed = (
      method: keyof typeof fedMethods,
      args: Record<string, unknown>,
      record: string,
    ) =>
    async () => {
      fedCalls.push(method);
      try {
        await fedMethods[method](args, fedContext);
      } catch (error) {
        if (/: (unavailable|timeout)\b/.test(String(error))) {
          throw new Unavailable();
        }
        throw error;
      }
      return records.get(record)!;
    };
    const ref = { behavior: "hub-federation", vault: VAULT, key: "join-m1" };
    const hubAccess = federationHub(
      {
        runModel: async ({ method, arguments: args }) => {
          const name = method === "listMembers"
            ? "members"
            : method === "listTokens"
            ? "tokens"
            : method === "getMember"
            ? "member-" + MEMBER
            : "token-" + MEMBER;
          try {
            await fed(method as keyof typeof fedMethods, args ?? {}, name)();
          } catch (error) {
            return { ok: false, error: { message: String(error) } };
          }
          return { ok: true, resources: [{ name }] };
        },
        readModelData: (_behavior, spec) =>
          Promise.resolve(
            [...records.entries()]
              .filter(([name]) =>
                spec === "members"
                  ? name === "members"
                  : spec === "tokens"
                  ? name === "tokens"
                  : name.startsWith(spec + "-")
              )
              .map(([name, attributes]) => ({ name, attributes })),
          ),
      },
      ref,
      renew ? "1m" : "10m",
    );

    // The member's secret files. Sign-in: the account's own Swamp Club key
    // and sign-in token, as a daemon has them (SWAMP_API_KEY_FILE and
    // SWAMP_SIGNIN_TOKEN), here made from this sandbox's cached sign-in.
    const config = Deno.env.get("SWAMP_CONFIG_DIR")!;
    const auth = JSON.parse(await Deno.readTextFile(config + "/auth.json"));
    const proof = JSON.parse(
      await Deno.readTextFile(config + "/auth_verified.json"),
    );
    const b64url = (s: string) =>
      btoa(String.fromCharCode(...bytes(s))).replaceAll("+", "-")
        .replaceAll("/", "_").replace(/=+$/, "");
    const secrets: Record<string, string> = {
      club: auth.apiKey,
      signin: b64url(proof.proof) + "." + proof.signature,
    };
    audit.add("Swamp Club key", secrets.club);
    audit.add("sign-in token", secrets.signin);

    // The smoke 2026.12.19.1 shipped, unchanged; remote switches the
    // member to the placed one in place.
    const workflow = await Deno.readFile(here("workflows/serve-smoke.yaml"));
    const smoke = await Deno.readFile(
      here("workflows/serve-smoke-placed.yaml"),
    );
    const behavior = await Deno.readFile(here("measure.ts"));
    const settings = {
      simulated: false,
      expected: {
        planDigest: "1".repeat(64),
        providerBinding: "2".repeat(64),
        machineId: crypto.randomUUID(),
      },
      target: undefined as unknown,
      layout,
      hub: HUB,
      hubName: HUB_NAME,
      member: MEMBER,
      federation: ref,
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
      serviceRevision: "3".repeat(64),
    };
    let rig!: Runtime;
    let copies = 0;
    let execs = 0;
    let delivers = 0;
    let mintedAt = 0;
    const seeded = { done: false };
    await step("the controller's runtime, under the live setting", async () => {
      settings.target = target;
      secrets.key = await Deno.readTextFile(tls + "/member.key");
      secrets.cert = await Deno.readTextFile(tls + "/member.pem");
      secrets.ca = await Deno.readTextFile(tls + "/ca.pem");
      audit.add("member TLS key", secrets.key);
      const real = relay!.remote;
      const remote: Remote = {
        verify: (t) => real.verify(t),
        exec: async (t, argv, ms, options) => {
          execs++;
          // Stands in for the member's one download of esbuild from npm.
          if (argv[2] === "install" && argv[3] === "behavior" && !seeded.done) {
            const cache = Deno.env.get("SWAMP_HOME") + "/deno-cache";
            const to = layout.root + "/home/deno-cache";
            await Deno.mkdir(to, { recursive: true, mode: 0o700 });
            for (const dir of ["dl", "npm"]) {
              const r = await run("cp", ["-r", cache + "/" + dir, to + "/"]);
              assert(r.success, "cannot seed the deno cache");
            }
            seeded.done = true;
          }
          const op = argv[0] === "/bin/sh" ? "helper-probe" : argv[2];
          try {
            const out = await real.exec(t, argv, ms, options);
            trace.push(
              op + " -> " + out.slice(0, op === "access" ? 6000 : 1200),
            );
            return out;
          } catch (error) {
            trace.push(
              op + " !! " + String((error as Error).message).slice(0, 400),
            );
            throw error;
          }
        },
        copy: (t, file, data, ms) => {
          copies++;
          trace.push("copy " + file.path.slice(file.path.lastIndexOf("/") + 1));
          return real.copy(t, file, data, ms);
        },
      };
      // With `renew`: the Hub goes away right after the first mint, before the
      // member can join, and comes back once that token has expired.
      const access: typeof hubAccess = renew
        ? {
          ...hubAccess,
          mint: async (name) => {
            const t = await hubAccess.mint(name);
            if (!mintedAt) {
              mintedAt = Date.now();
              await hubServe!.stop();
              hubServe = undefined;
            }
            return t;
          },
        }
        : hubAccess;
      const archive = await Deno.readFile(archivePath);
      rig = {
        dir: member + "/journal",
        config: settings as unknown as Settings,
        remote,
        deliverSecret: (t, file, data, ms, options) => {
          delivers++;
          assert.equal(options?.sudo === true, sudo);
          return harnessDelivery(keyFile)(t, file, data, ms, options);
        },
        sshKey: () => Deno.readTextFile(keyFile),
        withVerifiedTarget: (_expected, dispatch) => dispatch(),
        sources: {
          archive: () => Promise.resolve(archive),
          workflow: () => Promise.resolve(workflow),
          behavior: () => Promise.resolve(behavior),
          secret: (name) => Promise.resolve(bytes(secrets[name])),
          join: () =>
            fedContext.vaultService!.get(VAULT, "join-m1").then(bytes),
        },
        hubAccess: access,
        deadlineMs: 900000,
      };
      await initializeSimulation(rig.dir, rig.config);
    });
    const request = () => ({ ...settings.expected, target });

    let first: Awaited<ReturnType<typeof bootstrap>> | undefined;
    let firstCalls = 0;
    await step(
      "bootstrap: helper, pinned release, TLS, token auth, Hub join",
      async () => {
        const before = relay!.calls;
        if (renew) {
          const out = await bootstrap(request(), rig);
          assert.deepEqual(
            [out.status, out.enrollment, out.reason],
            ["pending", "pending", "check-in-pending"],
            JSON.stringify(out),
          );
          // The token outlives nothing: wait it out, then the Hub returns
          // and the member tries the expired token first.
          await new Promise((r) =>
            setTimeout(r, Math.max(0, mintedAt + 65000 - Date.now()))
          );
          await startHub();
          await new Promise((r) => setTimeout(r, 10000));
        }
        for (let attempt = 0; attempt < 6; attempt++) {
          first = await bootstrap(request(), rig);
          if (first.status !== "pending") break;
          // A first check-in the Hub has not seen yet: invoke again.
          await new Promise((r) => setTimeout(r, 5000));
        }
        firstCalls = relay!.calls - before;
        assert.deepEqual(
          { status: first!.status, reason: first!.reason },
          { status: "ready", reason: "verified" },
          "bootstrap: " + JSON.stringify(first) + "\n" +
            trace.map((t) => t.slice(0, t.startsWith("inspect") ? 1200 : 160))
              .join("\n") +
            "\nmember: " +
            await Deno.readTextFile(member + "/systemd/swamp-serve.service.log")
              .catch(() => "(no serve log)"),
        );
        assert.equal(first!.simulated, false);
        assert.equal(first!.synthetic, false);
        assert.equal(first!.version, release.version);
        // The helper is ours, byte for byte, and the release is the pin.
        const helper = await helperPayload(layout);
        assert.equal(
          await digest(await Deno.readFile(layout.helper)),
          helper.sha256,
        );
        assert.equal(
          await digest(await Deno.readFile(layout.root + "/swamp")),
          release.binary,
        );
        if (sudo) {
          // Nothing went through @swamp/ssh copy: every file and the helper
          // went under sudo, and every helper command too.
          assert.equal(copies, 0);
          const ran = (await Deno.readTextFile(sudoLog)).split("\n");
          assert(
            ran.includes(layout.helper),
            "the helper never ran under sudo",
          );
          assert(ran.includes("/bin/sh"), "no install or delivery under sudo");
        } else {
          await assert.rejects(() => Deno.lstat(sudoLog));
        }
        // The join file is gone once both sides confirmed.
        await assert.rejects(() => Deno.lstat(layout.root + "/join"));
        // The token came from one mint into the vault, and its vault key
        // went once the join used it.
        assert.equal(
          fedCalls.filter((m) => m === "mintToken").length,
          renew ? 2 : 1,
        );
        assert.equal(fedCalls.includes("revokeToken"), false);
        assert.equal(vault.size, 0, "the used token is still in the vault");
        const token = records.get("token-" + MEMBER)!;
        assert.equal(token.state, "used");
        assert.equal(token.vaultKeyDeleted, true);
        assert.match(String(token.sha256), /^[a-f0-9]{64}$/);
        const access = (await Deno.readTextFile(layout.root + "/access"))
          .trim();
        assert.match(access, /^serve-probe\./);
        audit.add("access token", access);
      },
    );

    let hubFingerprint!: Evidence["hubFingerprint"];
    await step(
      "the Hub sees the member online: TLS, token, local",
      async () => {
        const r = await viaHub(["get", MEMBER]);
        assert(r.success, r.err.slice(-1000));
        const m = json(r.out).member;
        assert.equal(m.memberId, first!.memberId);
        assert.equal(m.status, "online");
        assert.equal(m.fingerprint.swampVersion, release.version);
        assert.equal(m.fingerprint.federationRole, "member");
        assert.equal(m.fingerprint.workers.total, 0);
        hubFingerprint = {
          tls: m.fingerprint.tls,
          authMode: m.fingerprint.authMode,
          remoteOnly: m.fingerprint.remoteOnly,
        };
        assert.deepEqual(hubFingerprint, {
          tls: true,
          authMode: "token",
          remoteOnly: false,
        });
        assert(
          m.live.instances.some((i: { instanceId: string }) =>
            i.instanceId === first!.instanceId
          ),
        );
      },
    );

    let runId = "";
    await step(
      "smoke: a local run on the member, read back by run ID",
      async () => {
        const challenge = await digest(bytes(crypto.randomUUID()));
        const proof = await executeSmoke(
          boundMember(request(), rig),
          challenge,
          (id) => {
            runId = id;
            return Promise.resolve();
          },
        );
        assert.equal(proof.marker, challenge);
        // The independent measurement is the sandbox's own machine and boot.
        const machine = (await Deno.readTextFile("/etc/machine-id")).trim();
        const boot = text(
          (await new Deno.Command("cat", {
            args: ["/proc/sys/kernel/random/boot_id"],
          }).output()).stdout,
        ).trim();
        assert.equal(proof.digest, await digest(bytes(machine + "\n" + boot)));
      },
    );

    let repeatCalls = 0;
    await step("a second bootstrap changes nothing", async () => {
      const copiesBefore = copies;
      const deliversBefore = delivers;
      const before = relay!.calls;
      const calls = await Deno.readTextFile(member + "/systemd/calls");
      const again = await bootstrap(request(), rig);
      repeatCalls = relay!.calls - before;
      assert.equal(again.status, "ready", JSON.stringify(again));
      assert.equal(again.memberId, first!.memberId);
      assert.equal(again.instanceId, first!.instanceId);
      assert.equal(copies, copiesBefore, "something was copied again");
      assert.equal(delivers, deliversBefore, "something was delivered again");
      assert.equal(
        await Deno.readTextFile(member + "/systemd/calls"),
        calls,
        "systemd was asked again",
      );
    });

    if (remote) {
      // swamp in the member's repo, as the member's account runs it: the
      // daemon's environment and the pinned binary.
      const memberEnv = async () => {
        const signin = (await Deno.readTextFile(layout.root + "/signin"))
          .trim().replace(/^SWAMP_SIGNIN_TOKEN=/, "");
        return {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: layout.root,
          SWAMP_HOME: layout.root + "/home",
          SWAMP_CONFIG_DIR: layout.root + "/config",
          TMPDIR: layout.root + "/tmp",
          SWAMP_API_KEY_FILE: layout.root + "/club",
          SWAMP_NO_TELEMETRY: "1",
          SWAMP_NO_INBOX_NOTICE: "1",
          SWAMP_SIGNIN_TOKEN: signin,
        };
      };
      const memberSwamp = async (args: string[], keep = true) => {
        const r = await new Deno.Command(layout.root + "/swamp", {
          cwd: layout.root + "/repo",
          args,
          env: await memberEnv(),
          clearEnv: true,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
          signal: AbortSignal.timeout(120000),
        }).output();
        const out = text(r.stdout), err = text(r.stderr);
        if (keep) transcript.push(out, err);
        return { success: r.success, out, err };
      };
      const switched = {
        ...settings,
        remoteOnly: true,
        listen: LISTEN,
        smoke: { workflowHash: await digest(smoke), pool: POOL.pool },
        schedules: true,
        activity: true,
      };
      const remoteRig: Runtime = {
        ...rig,
        config: switched as unknown as Settings,
        sources: { ...rig.sources, workflow: () => Promise.resolve(smoke) },
      };

      await step(
        "an unplaced smoke is refused in the settings under remote-only",
        async () => {
          const { settings: schema } = await import("./state.ts");
          const bad = { ...switched, target, smoke: undefined };
          assert.equal(schema.safeParse(bad).success, false);
          const noListen = { ...switched, target, listen: undefined };
          assert.equal(schema.safeParse(noListen).success, false);
          assert.equal(
            schema.safeParse({ ...switched, target }).success,
            true,
          );
        },
      );

      await step(
        "the member as 2026.12.19.1 left it: its helper and its smoke",
        async () => {
          const { previousHelpers, previousHelperDigests } = await import(
            "./member_helper_previous.ts"
          );
          // The frozen helper's bytes, written where the old release put it.
          const old = bytes(previousHelpers(layout)[0]);
          assert.equal(
            await digest(old),
            (await previousHelperDigests(layout))[0],
          );
          await Deno.writeFile(layout.helper, old, { mode: 0o700 });
          const installed = await Deno.readFile(
            layout.root + "/repo/workflows/workflow-" +
              "a8268400-ba69-4cb8-9b6f-985f8a536561.yaml",
          );
          assert.equal(await digest(installed), settings.workflowHash);
        },
      );

      let switchCalls = 0;
      let switchedOut: Awaited<ReturnType<typeof bootstrap>> | undefined;
      await step(
        "in place: listener, remote-only and the placed smoke, one restart",
        async () => {
          const before = relay!.calls;
          const deliveredBefore = delivers;
          const calls = (await Deno.readTextFile(member + "/systemd/calls"))
            .split("\n").length;
          for (let attempt = 0; attempt < 8; attempt++) {
            switchedOut = await bootstrap(request(), remoteRig);
            if (switchedOut.status !== "pending") break;
            await new Promise((r) => setTimeout(r, 5000));
          }
          switchCalls = relay!.calls - before;
          assert.deepEqual(
            { status: switchedOut!.status, reason: switchedOut!.reason },
            { status: "ready", reason: "verified" },
            "switch: " + JSON.stringify(switchedOut) + "\n" +
              trace.slice(-30).map((t) => t.slice(0, 300)).join("\n") +
              "\nmember: " +
              (await Deno.readTextFile(
                member + "/systemd/swamp-serve.service.log",
              ).catch(() => "(no serve log)")).slice(-4000),
          );
          assert.equal(switchedOut!.memberId, first!.memberId);
          assert.notEqual(switchedOut!.instanceId, first!.instanceId);
          // The current helper replaced the old one.
          assert.equal(
            await digest(await Deno.readFile(layout.helper)),
            (await helperPayload(layout)).sha256,
          );
          const unitText = await Deno.readTextFile(
            units + "/swamp-serve.service",
          );
          assert(
            unitText.includes(
              "--host 0.0.0.0 --trusted-hosts " + LISTEN + " --port 9443",
            ) && unitText.includes(" --remote-only "),
            unitText,
          );
          const installed = await Deno.readFile(
            layout.root + "/repo/workflows/workflow-" +
              "a8268400-ba69-4cb8-9b6f-985f8a536561.yaml",
          );
          assert.equal(await digest(installed), await digest(smoke));
          // The Hub link in serve.yaml survived.
          const yaml = await Deno.readTextFile(
            layout.root + "/repo/.swamp/serve.yaml",
          );
          assert.match(yaml, /^ {2}hub: "https:\/\/localhost:18471"$/m);
          // And says what the unit does of schedules and the audit log.
          assert(!unitText.includes("--no-schedule"), unitText);
          assert.match(yaml, /^schedule: true$/m);
          assert.match(
            yaml,
            /^audit:\n {2}stores:\n {4}- target: repo\n {6}retention:\n {8}days: 30$/m,
          );
          const kept = new Deno.Command("find", {
            args: [layout.root + "/repo/.swamp", "-path", "*_audit/*.jsonl"],
          });
          // The serve that runs took it: it writes its events every 5 s.
          for (let i = 0;; i++) {
            if (text((await kept.output()).stdout).trim()) break;
            assert(i < 20, "no audit event was written");
            await new Promise((r) => setTimeout(r, 1000));
          }
          const systemd = (await Deno.readTextFile(member + "/systemd/calls"))
            .split("\n").slice(calls - 1).filter(Boolean);
          // Stopped for the admin token's local mint, started once with the
          // new unit and smoke.
          assert.deepEqual(
            systemd,
            [
              "stop swamp-serve.service",
              "daemon-reload",
              "enable --now swamp-serve.service",
            ],
            systemd.join(","),
          );
          const admin = (await Deno.readTextFile(layout.root + "/admin"))
            .trim();
          assert.match(admin, /^serve-admin\./);
          audit.add("admin token", admin);
          assert.equal(
            (await Deno.lstat(layout.root + "/admin")).mode! & 0o777,
            0o600,
          );
          assert.equal(vault.size, 0, "a join token was minted");
          // key, cert and ca went again with the new unit, nothing else
          // secret; with sudo the unit and the smoke go the same way.
          assert.equal(delivers - deliveredBefore, sudo ? 5 : 3);
        },
      );

      await step(
        "the listener: TLS on the network address, loopback as before",
        async () => {
          for (const host of [LISTEN, "localhost"]) {
            const r = await run("curl", [
              "-fsS",
              "--cacert",
              tls + "/ca.pem",
              "https://" + host + ":9443/ready",
            ], { keep: false });
            assert(r.success, host + ": " + r.err);
          }
          // Without the access token the API stays closed on it.
          const anon = await run("curl", [
            "-s",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "--cacert",
            tls + "/ca.pem",
            "https://" + LISTEN + ":9443/api/v1/health",
          ], { keep: false });
          assert(["401", "403"].includes(anon.out), anon.out);
        },
      );

      let worker: Deno.ChildProcess | undefined;
      let workerToken = "";
      await step(
        "a real worker joins over the listener with a pool label",
        async () => {
          // Through the member's serve with its admin token, as the
          // worker package does it on the member.
          const viaMember = [
            "--server",
            "https://localhost:9443",
            "--ca-cert",
            layout.root + "/ca",
            "--token-file",
            layout.root + "/admin",
            "--json",
          ];
          const created = await memberSwamp([
            "worker",
            "token",
            "create",
            "w-smoke",
            "--duration",
            "1h",
            "--max-enrollments",
            "1",
            "--label",
            "pool=" + POOL.pool,
            ...viaMember,
          ], false);
          assert(created.success, (created.out + created.err).slice(-2000));
          const t = json(created.out);
          workerToken = String(
            t.token ?? t.plaintext ?? t.secret ?? t.enrollmentToken ?? "",
          );
          assert(
            workerToken.length > 20,
            "token fields: " + Object.keys(t).join(","),
          );
          audit.add("worker token", workerToken);
          // The worker's server access token: a worker principal, no grants.
          const minted = await memberSwamp([
            "access",
            "token",
            "mint",
            "w-smoke-c",
            "--principal",
            "worker:w-smoke",
            ...viaMember,
          ], false);
          assert(minted.success, (minted.out + minted.err).slice(-2000));
          const revealed = await memberSwamp([
            "access",
            "token",
            "reveal",
            "w-smoke-c",
            "--yes",
            ...viaMember,
          ], false);
          assert(revealed.success, revealed.err.slice(-2000));
          const serverToken = String(json(revealed.out).token ?? "");
          assert(serverToken.startsWith("w-smoke-c."));
          audit.add("worker server token", serverToken);
          await Deno.mkdir(base + "/worker", { recursive: true });
          await Deno.writeTextFile(base + "/worker/server-token", serverToken, {
            mode: 0o600,
          });
          const tokenFile = base + "/worker/token";
          await Deno.mkdir(base + "/worker/cache", {
            recursive: true,
            mode: 0o700,
          });
          await Deno.writeTextFile(tokenFile, workerToken, { mode: 0o600 });
          const env = await memberEnv();
          worker = new Deno.Command(layout.root + "/swamp", {
            cwd: base + "/worker",
            args: [
              "worker",
              "connect",
              "wss://" + LISTEN + ":9443",
              "--token-file",
              tokenFile,
              "--server-token-file",
              base + "/worker/server-token",
              "--ca-cert",
              tls + "/ca.pem",
              "--label",
              "pool=" + POOL.pool,
              "--cache-dir",
              base + "/worker/cache",
            ],
            env: {
              ...env,
              HOME: base + "/worker",
              SWAMP_HOME: base + "/worker/home",
              SWAMP_CONFIG_DIR: base + "/worker/config",
              TMPDIR: base + "/worker/tmp",
            },
            clearEnv: true,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
          }).spawn();
          for (const d of ["home", "config", "tmp"]) {
            await Deno.mkdir(base + "/worker/" + d, { recursive: true });
          }
          await logTo(worker, base + "/worker.log");
          const deadline = Date.now() + 90000;
          let seen = false;
          while (!seen && Date.now() < deadline) {
            const r = await viaHub(["get", MEMBER], false);
            if (r.success) {
              seen = json(r.out).member?.fingerprint?.workers?.total >= 1;
            }
            if (!seen) await new Promise((r) => setTimeout(r, 2000));
          }
          assert(
            seen,
            "the worker never showed: " +
              (await Deno.readTextFile(base + "/worker.log")
                .catch(() => "")).slice(-3000),
          );
        },
      );

      await step(
        "the Hub sees the member remote-only, with its worker",
        async () => {
          const r = await viaHub(["get", MEMBER]);
          assert(r.success, r.err.slice(-1000));
          const m = json(r.out).member;
          assert.equal(m.fingerprint.remoteOnly, true);
          assert.equal(m.fingerprint.workers.total, 1);
          assert.equal(m.status, "online");
        },
      );

      let placedRun = "";
      await step(
        "smoke: placed on the worker by its label, read back by run ID",
        async () => {
          const challenge = await digest(bytes(crypto.randomUUID()));
          const proof = await executeSmoke(
            boundMember(request(), remoteRig),
            challenge,
            (id) => {
              placedRun = id;
              return Promise.resolve();
            },
          ).catch(async (error) => {
            // The run as swamp recorded it, for the failure.
            const h = placedRun
              ? await boundMember(request(), remoteRig).history(placedRun)
                .catch(() => null)
              : null;
            throw new Error(
              String(error) + "\nhistory: " + JSON.stringify(h).slice(0, 6000),
            );
          });
          assert.equal(proof.marker, challenge);
          const h = await boundMember(request(), remoteRig).history(placedRun);
          trace.push("placed history -> " + JSON.stringify(h).slice(0, 3000));
        },
      );

      await step(
        "a user's own workflow and definition run on the worker",
        async () => {
          const at = layout.root + "/repo/";
          await Deno.mkdir(at + "models/command/shell", { recursive: true });
          await Deno.writeTextFile(
            at + "models/command/shell/drain-probe.yaml",
            "type: command/shell\ntypeVersion: 2026.02.09.1\n" +
              "id: " + crypto.randomUUID() + "\nname: drain-probe\n" +
              "version: 1\ntags: {}\nglobalArguments: {}\nmethods: {}\n",
          );
          await Deno.writeTextFile(
            at + "workflows/workflow-drain-probe.yaml",
            `id: ${crypto.randomUUID()}
name: drain-probe
jobs:
  - name: main
    steps:
      - name: probe
        labels:
          pool: ${POOL.pool}
        task:
          type: behavior
          behavior: drain-probe
          methodName: execute
          inputs:
            run: echo probed
version: 1
`,
          );
          const r = await memberSwamp([
            "workflow",
            "run",
            "drain-probe",
            "--server",
            "https://localhost:9443",
            "--ca-cert",
            layout.root + "/ca",
            "--token-file",
            layout.root + "/admin",
            "--json",
          ]);
          const all = r.out + r.err;
          assert(r.success, all.slice(-3000));
          assert.match(all, /"status": "succeeded"/, all.slice(-3000));
        },
      );

      await step(
        "an unplaced step is refused under remote-only",
        async () => {
          const challenge = await digest(bytes(crypto.randomUUID()));
          // The smoke behavior's method run through the serve with no
          // placement: the step swamp runs for it is unplaced.
          const r = await memberSwamp([
            "behavior",
            "run",
            "serve-measure",
            "measure",
            "--input",
            "challenge=" + challenge,
            "--server",
            "https://localhost:9443",
            "--ca-cert",
            layout.root + "/ca",
            "--token-file",
            layout.root + "/access",
            "--json",
          ]);
          const all = r.out + r.err;
          assert.match(all, /remote-only/, all.slice(-3000));
          assert.match(all, /no placement/, all.slice(-3000));
        },
      );

      await step("a second in-place bootstrap changes nothing", async () => {
        const calls = await Deno.readTextFile(member + "/systemd/calls");
        const copiesBefore = copies;
        const deliversBefore = delivers;
        const again = await bootstrap(request(), remoteRig);
        assert.equal(again.status, "ready", JSON.stringify(again));
        assert.equal(again.instanceId, switchedOut!.instanceId);
        assert.deepEqual(again.userContent, { workflows: 1, definitions: 1 });
        assert.equal(copies, copiesBefore, "something was copied again");
        assert.equal(delivers, deliversBefore, "something was delivered");
        assert.equal(
          await Deno.readTextFile(member + "/systemd/calls"),
          calls,
          "systemd was asked again",
        );
        assert(switchCalls < 80, "switch made " + switchCalls + " calls");
      });

      await step(
        "new credentials: back when the serve does not start, and exchanged",
        async () => {
          const at = (name: string) => layout.root + "/" + name;
          const read = (name: string) => Deno.readTextFile(at(name));
          /** What the serve says to a token, over the member's own CA. */
          const says = async (token: string) => {
            const file = base + "/try-token";
            await Deno.writeTextFile(
              file,
              'header = "Authorization: Bearer ' + token.trim() + '"\n',
              { mode: 0o600 },
            );
            const r = await run("curl", [
              "-s",
              "-o",
              "/dev/null",
              "-w",
              "%{http_code}",
              "--cacert",
              at("ca"),
              "-K",
              file,
              "https://localhost:9443/api/v1/health",
            ], { keep: false });
            await Deno.remove(file);
            return r.out;
          };
          const same = await compareMember(request(), remoteRig);
          assert.deepEqual(same.differ, []);
          assert.equal(same.ca, secrets.ca);

          const before = {
            cert: secrets.cert,
            access: await read("access"),
            admin: await read("admin"),
          };
          await certificates(tls + "/new");
          secrets.key = await Deno.readTextFile(tls + "/new/member.key");
          secrets.cert = await Deno.readTextFile(tls + "/new/member.pem");
          // The member trusts the Hub with this file too: its CA stays in it.
          secrets.ca = await Deno.readTextFile(tls + "/new/ca.pem") +
            secrets.ca;
          audit.add("new member TLS key", secrets.key);
          await checkCertificate(remoteRig.sources.secret, LISTEN);
          const { differ } = await compareMember(request(), remoteRig);
          assert.deepEqual(differ, ["key", "cert", "ca"]);

          // The serve does not start with the new certificate.
          const rotation = {
            run: crypto.randomUUID(),
            files: differ,
            tokens: true,
          };
          const refused = member + "/systemd/refused-cert";
          await Deno.writeTextFile(refused, secrets.cert);
          const failed = await exchangeFiles(request(), remoteRig, rotation);
          assert.deepEqual([failed.exchanged, failed.running], [false, true]);
          assert.equal(await read("cert"), before.cert);
          const access = await read("access"), admin = await read("admin");
          audit.add("access token 2", access);
          audit.add("admin token 2", admin);
          assert.notEqual(access, before.access);
          assert.notEqual(admin, before.admin);
          // The new tokens stay with the old files.
          assert.deepEqual(
            [await says(before.access), await says(before.admin)],
            ["401", "401"],
          );
          assert.equal(await says(access), "200");
          await Deno.remove(refused);

          // Again, and it does. The tokens are not replaced twice.
          const done = await exchangeFiles(request(), remoteRig, rotation);
          assert.deepEqual([done.exchanged, done.running], [true, true]);
          assert.equal(await read("cert"), secrets.cert);
          assert.equal(await read("access"), access);
          assert.equal(await says(access), "200");
          const calls = await Deno.readTextFile(member + "/systemd/calls");
          assert((await exchangeFiles(request(), remoteRig, rotation)).running);
          assert.equal(
            await Deno.readTextFile(member + "/systemd/calls"),
            calls,
            "a finished exchange was made again",
          );
          await assert.rejects(
            () =>
              exchangeFiles(request(), remoteRig, {
                ...rotation,
                run: crypto.randomUUID(),
              }),
            /member credentials: other-run/,
          );

          // Back later on, when something after it fails, and there again.
          assert(
            (await exchangeBack(request(), remoteRig, rotation.run))
              .running,
          );
          assert.equal(await read("cert"), before.cert);
          assert(
            (await exchangeFiles(request(), remoteRig, rotation))
              .exchanged,
          );
          assert.equal(await read("ca"), secrets.ca);
          assert.equal(
            await exchangeDone(request(), remoteRig, rotation.run),
            "refused",
          );
          assert.equal(
            await exchangeDone(request(), remoteRig, rotation.run),
            "none",
          );
          for await (const entry of Deno.readDir(layout.root)) {
            assert(!/^\.previous|\.next$|^\.stopped$/.test(entry.name));
          }
          assert.deepEqual(
            (await compareMember(request(), remoteRig)).differ,
            [],
          );
          let out = await bootstrap(request(), remoteRig);
          // The Hub has not seen the last of the restarts yet.
          for (let n = 0; out.status === "pending" && n < 6; n++) {
            await new Promise((r) => setTimeout(r, 5000));
            out = await bootstrap(request(), remoteRig);
          }
          assert.equal(out.status, "ready", JSON.stringify(out));
          assert.equal(out.memberId, first!.memberId);
          console.error("exchange seconds: " + done.seconds);
        },
      );

      try {
        worker?.kill("SIGTERM");
        await worker?.status;
      } catch { /* gone */ }
    }

    if (!remote) {
      await step("a damaged member is looked at and put back", async () => {
        const look = () => lookAtMember(request(), rig);
        const whole = await look();
        // swamp's own thirty days.
        const left = Date.parse(whole.tokens.probe!) - Date.now();
        assert(left > 28 * 86400000 && left < 31 * 86400000, String(left));
        assert.equal(whole.tokens.admin, null);
        assert.deepEqual(
          { ...whole, instanceId: null, tokens: null },
          {
            reach: "answers",
            running: true,
            broken: [],
            lost: [],
            exposed: [],
            shadow: null,
            userContent: { workflows: 0, definitions: 0 },
            staged: false,
            serve: "ready",
            instanceId: null,
            tokens: null,
          },
        );
        // Everything a reinstall puts back, gone or changed under a serve
        // that still runs.
        const at = (name: string) => layout.root + "/" + name;
        for (const name of ["swamp", "cert", "access"]) {
          await Deno.remove(at(name));
        }
        await Deno.writeTextFile(at("ca"), "changed");
        const unitFile = layout.units + "/swamp-serve.service";
        const unitText = await Deno.readTextFile(unitFile);
        await Deno.writeTextFile(unitFile, unitText + "# changed\n");
        const measure = at("repo/extensions/models/serve/measure.ts");
        await Deno.writeTextFile(measure, "// changed\n");
        const definition = at(
          "repo/models/@ehazlett/swamp/measure/serve-measure.yaml",
        );
        await Deno.writeTextFile(definition, "name: serve-measure\n");
        // A user's own, which stays as it is through all of it.
        const mine = at("repo/workflows/workflow-mine.yaml");
        const text = "id: " + crypto.randomUUID() + "\nname: mine\n" +
          "jobs: []\nversion: 1\n";
        await Deno.writeTextFile(mine, text);
        const broken = await look();
        assert.equal(broken.running, true);
        assert.deepEqual(broken.lost, []);
        assert.deepEqual(broken.broken, [
          "binary",
          "secret files",
          "smoke",
          "unit",
          "client",
        ]);
        const before = relay!.calls;
        await mendMember(request(), rig, { reinstall: true });
        const calls = relay!.calls - before;
        assert(calls < 60, "the repair made " + calls + " calls");
        const stopped = await look();
        assert.equal(stopped.running, false);
        assert.deepEqual([stopped.broken, stopped.lost], [[], []]);
        assert.deepEqual(stopped.userContent, { workflows: 1, definitions: 0 });
        assert.equal(await Deno.readTextFile(mine), text);
        assert.match(
          await Deno.readTextFile(definition),
          /^type: '@ehazlett\/swamp\/measure'$/m,
        );
        const out = await bootstrap(request(), rig);
        assert.equal(out.status, "ready", JSON.stringify(out));
        assert.deepEqual(out.userContent, { workflows: 1, definitions: 0 });
        assert.equal(out.memberId, first!.memberId);
        assert.notEqual(out.instanceId, whole.instanceId);
        assert.equal(await Deno.readTextFile(unitFile), unitText);
        // A restart alone, on a member that has everything.
        await mendMember(request(), rig, { reinstall: false });
        assert.equal((await look()).running, false);
        const again = await bootstrap(request(), rig);
        assert.equal(again.status, "ready", JSON.stringify(again));
        assert.equal((await look()).serve, "ready");
        // One that others can read is for a person: it is not written over.
        await Deno.chmod(at("key"), 0o644);
        const exposed = await look();
        assert.deepEqual([exposed.exposed, exposed.broken], [["key"], []]);
        await assert.rejects(
          () => mendMember(request(), rig, { reinstall: true }),
          MendError,
        );
        assert.equal((await Deno.stat(at("key"))).mode! & 0o777, 0o644);
        await Deno.chmod(at("key"), 0o600);
        assert.equal(
          (await bootstrap(request(), rig)).status,
          "ready",
        );
        // Its repo cannot be made again: that is said, and nothing is done.
        await mendMember(request(), rig, { reinstall: false });
        await Deno.rename(at("repo"), at("repo-away"));
        assert.deepEqual((await look()).lost, ["repo"]);
        await assert.rejects(
          () => mendMember(request(), rig, { reinstall: true }),
          (e) => e instanceof MendError && e.permanent,
        );
        await Deno.rename(at("repo-away"), at("repo"));
      });
    }

    await step(
      "a helper that is not ours is refused before anything is written",
      async () => {
        const other = base + "/other";
        await Deno.mkdir(other + "/libexec", { recursive: true });
        await Deno.writeTextFile(
          other + "/libexec/swamp-serve-helper",
          "#!/bin/sh\necho '{}'\n",
          { mode: 0o700 },
        );
        const otherSettings = {
          ...settings,
          expected: { ...settings.expected, machineId: crypto.randomUUID() },
          layout: {
            ...layout,
            root: other + "/root",
            helper: other + "/libexec/swamp-serve-helper",
          },
        };
        const otherRig: Runtime = {
          ...rig,
          dir: other + "/journal",
          config: otherSettings as unknown as Settings,
        };
        await initializeSimulation(otherRig.dir, otherRig.config);
        const copiesBefore = copies;
        const out = await bootstrap(
          { ...otherSettings.expected, target },
          otherRig,
        );
        assert.deepEqual(
          { status: out.status, phase: out.phase, reason: out.reason },
          { status: "blocked", phase: "guest", reason: "foreign-installation" },
        );
        assert.equal(copies, copiesBefore);
        await assert.rejects(() => Deno.lstat(other + "/root"));
      },
    );

    await relay!.stop();
    relay = undefined;
    await hubServe?.stop();
    hubServe = undefined;
    // The member serve was started by the fake systemctl.
    const pid = await Deno.readTextFile(
      member + "/systemd/swamp-serve.service.pid",
    ).catch(() => "");
    if (pid.trim()) {
      try {
        Deno.kill(Number(pid.trim()), "SIGTERM");
      } catch { /* gone */ }
    }

    let files = 0;
    await step(
      "secret audit: no secret in anything stored or printed",
      async () => {
        const hits: string[] = [];
        // In the member's private directory, only the secret files
        // themselves, the binary and swamp's runtime cache are left out:
        // its repo (the serve's datastore, the smoke run's records), its
        // config and everything else are read.
        const own = [
          "club",
          "signin",
          "key",
          "cert",
          "ca",
          "access",
          "join",
          "admin",
        ]
          .map((f) => layout.root + "/" + f);
        const skip = (p: string) =>
          own.includes(p) || p === layout.root + "/swamp" ||
          p.startsWith(layout.root + "/home/") ||
          p.startsWith(sshd!.dir + "/") ||
          p.startsWith(tls + "/") || p === adminFile ||
          // The worker's own token files.
          p === base + "/worker/token" || p === base + "/worker/server-token" ||
          // The sandbox's cached sign-in: where the test took it from.
          p.startsWith(config + "/");
        await settled(async () => {
          files = 0;
          hits.length = 0;
          for await (const path of walk(base)) {
            if (skip(path)) continue;
            files++;
            try {
              await audit.checkFile(path);
            } catch (error) {
              if (error instanceof Deno.errors.NotFound) throw error;
              hits.push((error as Error).message);
            }
          }
        });
        for (const chunk of [...transcript, ...printed]) {
          const hit = audit.find(chunk);
          if (hit) hits.push("printed: " + hit.secret + " (" + hit.form + ")");
        }
        assert.deepEqual(hits, [], "secret audit hits");
        assert(files > 100, "the audit read too little: " + files);
        // It does find a planted copy.
        const planted = repo.dir + "/.swamp/planted";
        await Deno.writeTextFile(planted, "x" + secrets.signin + "x");
        await assert.rejects(() => audit.checkFile(planted));
        await Deno.remove(planted);
        // No private key at all (the harness's SSH keys included) in the
        // controller's repo, with every command @swamp/ssh recorded, or in
        // the member's repo.
        await repo.audit(repo.dir);
        await repo.audit(layout.root + "/repo");
      },
    );

    evidence = {
      evidence: true,
      simulated: first!.simulated,
      version: first!.version,
      memberId: first!.memberId,
      instanceId: first!.instanceId,
      runId,
      smoke: "verified",
      measurement: "matches",
      hubFingerprint,
      sshCalls: { first: firstCalls, repeat: repeatCalls },
      secrets: audit.names,
      files,
    };
    console.log(JSON.stringify(evidence));
    assert(execs > 0);
  } finally {
    await relay?.stop().catch(() => {});
    await hubServe?.stop().catch(() => {});
    await sshd?.stop().catch(() => {});
  }
}

/** Run the check in one sandbox. One line per step. */
export async function runMemberCheck(
  archive: string,
  options: { sudo?: boolean; renew?: boolean; remote?: boolean } = {},
) {
  const result = await inSlot(here(import.meta.url), [
    archive,
    options.sudo ? "sudo" : "",
    options.renew ? "renew" : "",
    options.remote ? "remote" : "",
  ]);
  const lines: (Step | Evidence)[] = [];
  for (const line of result.stdout.split("\n")) {
    try {
      lines.push(JSON.parse(line));
    } catch { /* not a result line */ }
  }
  return { ...result, lines };
}

/** Where the real release archive is kept between runs. */
export function releaseCache(version: string = release.version) {
  const home = Deno.env.get("XDG_CACHE_HOME") ??
    Deno.env.get("HOME") + "/.cache";
  return home + "/swamp-serve/swamp-" + version +
    "-binary-linux-x86_64.tar.gz";
}

/**
 * A known build (the first one), from the cache or downloaded once from swamp's own
 * artifact store, and checked by size and digest either way.
 */
export async function pinnedArchive(version: string = release.version) {
  const build = buildOf(version);
  const path = releaseCache(version);
  const ok = async () => {
    try {
      const data = await Deno.readFile(path);
      return data.length === build.archiveSize &&
        await digest(data) === build.archive;
    } catch {
      return false;
    }
  };
  if (await ok()) return path;
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  // Test files run side by side: each download goes to a file of its own.
  const part = path + "." + crypto.randomUUID() + ".part";
  const r = await new Deno.Command("curl", {
    args: ["-fsSL", "--proto", "=https", "-o", part, buildUrl(version)],
  }).output();
  if (!r.success) throw new Error("cannot download the pinned release");
  await Deno.rename(part, path);
  if (!(await ok())) {
    await Deno.remove(path);
    throw new Error("the downloaded release is not the pinned one");
  }
  return path;
}

if (import.meta.main) {
  if (insideSandbox()) {
    await check(
      Deno.args[0],
      Deno.args[1] === "sudo",
      Deno.args[2] === "renew",
      Deno.args[3] === "remote",
    );
  } else {
    const result = await runMemberCheck(await pinnedArchive());
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.slice(-6000));
      Deno.exit(1);
    }
  }
}
