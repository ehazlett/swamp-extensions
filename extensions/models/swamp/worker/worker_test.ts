// @ehazlett/swamp/worker, offline. The scenarios run in one bubblewrap
// sandbox (check_worker.ts): a real member serve, a real `swamp worker
// connect`, the real behavior through the swamp CLI and the pinned
// @swamp/ssh. The pinned release archive is downloaded once into
// ~/.cache/swamp-serve (checked by digest) when it is not there yet.
// WORKER_SANDBOX=0 skips the sandbox, WORKER_SANDBOX=1 runs it in a fast run
// (SWAMP_TESTS=fast), which otherwise leaves it out; see ../test_plan.ts.
// The other tests need nothing.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { createHash } from "node:crypto";
import { pinnedArchive } from "../serve/check_member.ts";
import { enabled, has, memberHost } from "../test_plan.ts";
import { allNames, type Line, runWorkerChecks } from "./check_worker.ts";
import {
  memberScript,
  memberSecretArgv,
  memberSecretScript,
  packed,
  secretOps,
} from "./member_script.ts";
import { adoptScript } from "./adopt_script.ts";
import {
  archiveUrl,
  artifactStore,
  olderThan,
  type Platform,
  releasePlatform,
} from "./release.ts";
import { workerScript } from "./worker_script.ts";
import {
  connect,
  deliverToken,
  memberPaths,
  memberSettings,
  RecordedFailure,
  revoke,
  update,
  workerModel,
  type WorkerRuntime,
  workerSettings,
  workerUnit,
} from "./worker.ts";

const sandboxed = enabled("WORKER_SANDBOX") && has("worker", memberHost);
let started: ReturnType<typeof runWorkerChecks> | undefined;
const once = async () =>
  await (started ??= runWorkerChecks(await pinnedArchive(), allNames));

for (const name of allNames) {
  Deno.test({
    name: "worker: " + name,
    ignore: !sandboxed,
    async fn() {
      const run = await once();
      const line = run.lines.find((l): l is Line =>
        "name" in l && l.name === name
      );
      assert(
        line,
        "the scenario did not run:\n" + run.stdout.slice(-3000) +
          run.stderr.slice(-3000),
      );
      assert(line.ok, line.error);
    },
  });
}

Deno.test({
  name: "worker: no token or key is in swamp's data, logs or output",
  ignore: !sandboxed,
  async fn() {
    const run = await once();
    const scan = run.lines.find((l) => "scan" in l) as
      | { scan: true; files: number; secrets: string[] }
      | undefined;
    assert(scan, "the secret scan did not finish:\n" + run.stderr.slice(-3000));
    for (
      const s of ["worker token", "worker server-token", "member admin token"]
    ) assert(scan.secrets.includes(s), s + " was not audited");
  },
});

const key =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwoJqEX+UZOwlWOAVLsIOmK7W/7GW6ial4Ob2Xj245I";
const target = (host: string, user = "root") => ({
  address: "192.0.2.7",
  port: 22,
  user,
  hostKey: key,
  hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
  key: { vault: "aster", key: host + "-key" },
  fleet: "aster",
  host,
});
const settings = {
  target: target("w1"),
  name: "build-1",
  labels: { pool: "build" },
  url: "wss://192.0.2.17:9443",
  ca: { vault: "aster", key: "cluster-ca" },
  member: { target: target("m1", "debian"), sudo: true },
};

Deno.test("worker: defaults are the pinned release, serve's member layout and 30 days", () => {
  const s = workerSettings.parse(settings);
  assertEquals(s.tokenDuration, "30d");
  assertEquals(s.layout.root, "/var/lib/swamp-worker");
  assertEquals(s.layout.owner, "swamp-worker");
  assertMatch(s.release.url, /^https:\/\/artifacts\.swamp-club\.com\/swamp\//);
  assertEquals(memberPaths(s.member), {
    binary: "/var/lib/swamp-serve/swamp",
    home: "/var/lib/swamp-serve",
    swampHome: "/var/lib/swamp-serve/home",
    configDir: "/var/lib/swamp-serve/config",
    clubFile: "/var/lib/swamp-serve/club",
    signinFile: "/var/lib/swamp-serve/signin",
    envFile: "-",
    tokenFile: "/var/lib/swamp-serve/admin",
    caCert: "/var/lib/swamp-serve/ca",
    repo: "/var/lib/swamp-serve/repo",
  });
  assertEquals(s.member.server, "https://localhost:9443");
});

Deno.test("worker: the unit runs connect with the token files, cache dir, labels and CA", () => {
  const s = workerSettings.parse({
    ...settings,
    labels: { region: "lab", pool: "build" },
  });
  const unit = workerUnit(s);
  assertMatch(
    unit,
    /\nExecStart=\/usr\/local\/bin\/swamp worker connect wss:\/\/192\.0\.2\.17:9443 --token-file \/var\/lib\/swamp-worker\/secrets\/token --server-token-file \/var\/lib\/swamp-worker\/secrets\/server-token --cache-dir \/var\/lib\/swamp-worker\/cache --ca-cert \/var\/lib\/swamp-worker\/ca\.pem --concurrency 1 --label pool=build --label region=lab\n/,
  );
  assertMatch(unit, /\nUser=swamp-worker\n/);
  assertMatch(unit, /\nKillMode=mixed\n/);
  assertMatch(unit, /\nTimeoutStopSec=900\n/);
  assert(!/token[^-]*=[A-Za-z0-9]{20}/.test(unit));
});

Deno.test("worker: settings refuse odd values", () => {
  for (
    const change of [
      { url: "ws://10.0.0.1:9443" },
      { url: "wss://10.0.0.1:9443/path" },
      { url: "wss://member.example?a b" },
      { url: "wss://member.example?%n" },
      { url: "wss://member.example:99999" },
      { name: "Build 1" },
      { labels: { pool: "a b" } },
      { tokenDuration: "30 days" },
      { ca: { pem: "not a cert" } },
      { member: { ...settings.member, server: "https://10.0.0.1:9443" } },
      { layout: { root: "/var/lib/../etc" } },
    ]
  ) {
    assert(
      !workerSettings.safeParse({ ...settings, ...change }).success,
      JSON.stringify(change),
    );
  }
  assert(memberSettings.safeParse({ target: target("m") }).success);
});

Deno.test("worker: the remote scripts are valid sh", async () => {
  for (
    const script of [
      workerScript,
      adoptScript,
      memberScript,
      memberSecretScript,
      packed(memberSecretScript),
    ]
  ) {
    const out = await new Deno.Command("sh", {
      args: ["-n", "-c", script],
      stderr: "piped",
    }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
    assert(!script.includes("\\${"));
  }
});

// swamp prints its --json errors on standard error, and a banner there too.
Deno.test("worker: a member's refusal says which one it is", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const me = new TextDecoder().decode(
      (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
    ).trim();
    const revoke = async (script: string) => {
      await Deno.writeTextFile(dir + "/swamp", "#!/bin/sh\n" + script, {
        mode: 0o755,
      });
      const out = await new Deno.Command("sh", {
        args: [
          ...["-c", memberScript, "swamp-worker-member", "revoke", me],
          ...[dir + "/swamp", "https://localhost:9443", dir + "/admin"],
          ...[dir + "/ca", dir, dir, dir, "-", "-", "-", dir, "build-1"],
        ],
      }).output();
      assert(out.success);
      return JSON.parse(new TextDecoder().decode(out.stdout));
    };
    const refuse = (why: string) =>
      `echo "     Remote   https://localhost:9443" >&2
printf '{\\n  "error": "%s"\\n}\\n' "${why}" >&2; exit 1\n`;
    assertEquals(
      await revoke(
        refuse("Server reported unauthorized: Access denied: user:a"),
      ),
      { error: "unauthorized" },
    );
    assertEquals(
      await revoke(refuse("Enrollment token 'build-1' not found.")),
      { absent: true },
    );
    assertEquals(await revoke(refuse("Something else")), { error: "revoke" });
    assertEquals(
      await revoke(`echo banner >&2; echo '{"state":"revoked"}'\n`),
      { state: "revoked" },
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("worker: reach says whether a TCP connection opens", async () => {
  const reach = async (host: string, port: number) => {
    const out = await new Deno.Command("sh", {
      args: ["-c", workerScript, "swamp-worker", "reach", host, String(port)],
      stdout: "piped",
      stderr: "null",
    }).output();
    assert(out.success);
    return JSON.parse(new TextDecoder().decode(out.stdout));
  };
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr;
  assertEquals(await reach("127.0.0.1", port), { reach: "open" });
  listener.close();
  assertEquals(await reach("127.0.0.1", port), { reach: "refused" });
});

Deno.test("worker: one that does not connect says whether its machine reaches the serve", async () => {
  const s = workerSettings.parse(settings);
  const cases: [Record<string, string> | null, string][] = [
    [
      { reach: "timeout" },
      "worker machine cannot reach the serve at 192.0.2.17:9443 (timeout)",
    ],
    [
      { reach: "refused" },
      "worker machine cannot reach the serve at 192.0.2.17:9443 (refused)",
    ],
    [{ reach: "open" }, "not-connected"],
    [{ reach: "unknown" }, "not-connected"],
    [null, "not-connected"],
  ];
  for (const [answer, reason] of cases) {
    const { rt } = recording({});
    const asked: string[][] = [];
    const digest = async (text: string) =>
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      ).toHex();
    const unit = await digest(workerUnit(s));
    rt.timeoutMs = 19000;
    rt.remote.exec = (_t, argv) => {
      const [, , , who, op] = argv;
      const reply = (value: unknown) => Promise.resolve(JSON.stringify(value));
      if (who === "swamp-worker-member") {
        return reply(op === "workers" ? { workers: [] } : []);
      }
      if (op === "reach") {
        asked.push(argv.slice(5));
        return answer ? reply(answer) : Promise.reject(new Error("no"));
      }
      return reply({
        arch: "x86_64",
        uid: 0,
        root: "swamp-worker:700",
        secrets: "swamp-worker:700",
        binary: s.release.binary,
        unit,
        ca: "x",
        token: true,
        serverToken: true,
        active: "active",
      });
    };
    const e = await connect(settings, rt).then(() => null, (e) => e);
    assert(e instanceof Error);
    assert(e.message.includes(reason), e.message);
    assertEquals(asked, [["192.0.2.17", "9443"]]);
  }
});

/** A runtime that records what went where; nothing reaches a machine. */
function recording(member: unknown) {
  const execs: string[][] = [];
  const captures: string[][] = [];
  const rt: WorkerRuntime = {
    remote: {
      verify: () => Promise.resolve(),
      exec: (_t, argv) => {
        execs.push(argv);
        const op = argv[0] === "/bin/sh" ? argv[4] : "";
        if (argv[3] === "swamp-worker" && op === "probe") {
          return Promise.resolve(JSON.stringify({
            arch: "x86_64",
            uid: 0,
            root: "swamp-worker:700",
            secrets: "swamp-worker:700",
            token: false,
            serverToken: false,
          }));
        }
        if (op === "tokens") return Promise.resolve("[]");
        if (op === "servers") return Promise.resolve("[]");
        return Promise.resolve(JSON.stringify(member));
      },
      copy: () => Promise.resolve(),
    },
    deliver: () => Promise.resolve(),
    capture: (_t, argv) => {
      captures.push(argv);
      return Promise.resolve(new TextEncoder().encode("tok.secret\n"));
    },
    secret: () => Promise.reject(new Error("no vault")),
  };
  return { rt, execs, captures };
}

Deno.test("worker: revoke asks the member only, and names no secret", async () => {
  const { rt, execs, captures } = recording({ state: "revoked" });
  const record = await revoke(settings, rt);
  assertEquals(record.phase, "revoked");
  assertEquals(record.ok, true);
  assertEquals(record.summary.token, "revoked");
  assertEquals(record.summary.revokedServerTokens, 0);
  assertEquals(captures, []);
  assert(execs.length > 0);
  for (const argv of execs) assert(argv.includes("swamp-worker-member"));
});

Deno.test("worker: the secret script goes as one argument and decodes back", async () => {
  const argv = memberSecretArgv(["reveal", "x"]);
  assert(argv[3].length <= 4096, String(argv[3].length));
  const out = await new Deno.Command("sh", {
    args: ["-c", 'printf %s "$0" | base64 -d', argv[3]],
    stdout: "piped",
  }).output();
  assertEquals(
    new TextDecoder().decode(out.stdout),
    packed(memberSecretScript),
  );
});

Deno.test("worker: token output never goes through @swamp/ssh", async () => {
  const { rt, execs, captures } = recording({});
  const record = await deliverToken(settings, rt);
  // Both tokens came from the member through capture, under sudo there.
  assertEquals(captures.map((a) => a[7]), ["create", "mint-server"]);
  // One-line arguments only: serve's capture refuses any other.
  for (const a of captures) assert(a.every((x) => !x.includes("\n")));
  for (const a of captures) assertEquals(a.slice(0, 3), ["sudo", "-n", "--"]);
  for (const argv of execs) {
    const op = argv[3] === "swamp-worker-member" ? argv[4] : "";
    assert(!(secretOps as readonly string[]).includes(op), op);
  }
  assertEquals(record.secrets.map((s) => s.source), ["minted", "minted"]);
  assert(!JSON.stringify(record).includes("tok.secret"));
});

Deno.test("worker: files the member does not know are sent again, and a worker that read them is drained", async () => {
  const sha = async (text: string) =>
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ).toHex();
  const same = await sha("tok.secret\n");
  const later = new Date(Date.now() + 3600000).toISOString();
  for (
    const [token, serverToken, expected, stops] of [
      [same, same, ["kept", "kept"], 0],
      [same, "0".repeat(64), ["kept", "revealed"], 1],
      ["0".repeat(64), same, ["revealed", "kept"], 1],
    ] as const
  ) {
    const { rt } = recording({});
    const ops: string[] = [];
    rt.remote.exec = (_t, argv) => {
      const [, , , who, op] = argv;
      const reply = (value: unknown) => Promise.resolve(JSON.stringify(value));
      if (who === "swamp-worker-member") {
        return reply([
          op === "tokens"
            ? {
              name: settings.name,
              state: "enrolled",
              expiresAt: later,
              labels: settings.labels,
              bindings: [],
            }
            : {
              name: settings.name + "-c1",
              state: "active",
              principalId: "worker:" + settings.name,
              effectiveState: "active",
              createdAt: later,
              expiresAt: later,
            },
        ]);
      }
      ops.push(op);
      if (op === "sha") return reply({ token, serverToken });
      if (op === "stop") return reply({ stop: "stopped" });
      return reply({
        arch: "x86_64",
        uid: 0,
        root: "swamp-worker:700",
        secrets: "swamp-worker:700",
        token: true,
        serverToken: true,
        active: "active",
      });
    };
    const record = await deliverToken(settings, rt);
    assertEquals(
      [record.summary.token, record.summary.serverToken],
      [...expected],
    );
    assertEquals(ops.filter((op) => op === "stop").length, stops);
  }
});

/** A worker machine and member for `update`, each operation recorded. */
function updatable(
  change: {
    probe?: Record<string, unknown>;
    token?: Record<string, unknown> | null;
    servers?: unknown[];
    replies?: Record<string, unknown>;
    /** The version the swamp there says it is. */
    has?: string;
    /** The member's serve's. */
    member?: string;
  } = {},
) {
  const s = workerSettings.parse({
    ...settings,
    ca: {
      pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n",
    },
  });
  const { rt, captures } = recording({});
  const ops: string[] = [];
  const later = new Date(Date.now() + 3600000).toISOString();
  const machineId = "0f0e0d0c-0000-4000-8000-000000000001";
  const at: Record<string, unknown> = {
    arch: "x86_64",
    uid: 0,
    root: "swamp-worker:700",
    secrets: "swamp-worker:700",
    binary: "1".repeat(64),
    unit: "2".repeat(64),
    ca: "3".repeat(64),
    token: true,
    serverToken: true,
    machineId,
    active: "active",
    ...change.probe,
  };
  rt.pollMs = 1;
  rt.remote.copy = (_t, file, data) => {
    if (file.path.endsWith("/ca.pem")) at.ca = digestOf(data);
    return Promise.resolve();
  };
  const digestOf = (data: Uint8Array) =>
    createHash("sha256").update(data).digest("hex");
  rt.remote.exec = (_t, argv) => {
    const [, , , who, op, ...args] = argv;
    const reply = (value: unknown) => Promise.resolve(JSON.stringify(value));
    if (who === "swamp-worker-member") {
      if (op === "version") {
        return reply({ version: change.member ?? LATER, stale: false });
      }
      if (op === "workers") {
        return reply({ workers: [{ name: s.name, status: "idle" }] });
      }
      if (op === "servers") {
        return reply(
          change.servers ?? [{
            name: s.name + "-c1",
            state: "active",
            principalId: "worker:" + s.name,
            expiresAt: later,
          }],
        );
      }
      return reply(
        change.token === null ? [] : [{
          name: s.name,
          state: "enrolled",
          expiresAt: later,
          labels: s.labels,
          bindings: [{ machineId }],
          ...change.token,
        }],
      );
    }
    if (op === "probe") return reply(at);
    ops.push(op);
    const special = change.replies?.[op];
    if (special) return reply(special);
    if (op === "version") return reply({ version: change.has ?? "unknown" });
    if (op === "binary") {
      const kept = at.binary === args[3];
      at.binary = args[3];
      return reply({ binary: kept ? "kept" : "installed" });
    }
    if (op === "unit") {
      const kept = at.unit === args[3];
      at.unit = args[3];
      return reply({ unit: kept ? "kept" : "installed" });
    }
    if (op === "stop") {
      at.active = "inactive";
      return reply({ stop: "stopped" });
    }
    if (op === "start") {
      const was = at.active;
      at.active = "active";
      return reply({ start: was === "active" ? "unchanged" : "started" });
    }
    return reply({ account: "swamp-worker", created: false });
  };
  return { s, rt, ops, captures };
}

Deno.test("worker: update replaces the files, then drains and starts; a repeat restarts nothing", async () => {
  const { s, rt, ops, captures } = updatable();
  const first = await update(s, rt);
  assertEquals(first.phase, "updated");
  assertEquals(first.summary.changed, true);
  assertEquals(first.summary.previousBinary, "1".repeat(64));
  assertEquals(ops, ["version", "binary", "account", "unit", "stop", "start"]);
  ops.length = 0;
  const second = await update(s, rt);
  assertEquals(second.summary.changed, false);
  assertEquals(second.summary.start, "unchanged");
  assertEquals(ops, ["binary", "account", "unit", "start"]);
  // No token is made, read or sent.
  assertEquals(captures, []);
});

Deno.test("worker: update refuses, before it touches anything, a worker that could not come back", async () => {
  const cases: [Parameters<typeof updatable>[0], string][] = [
    [{ probe: { binary: "none" } }, "not-installed"],
    [{ probe: { unit: "none" } }, "not-installed"],
    [{ probe: { root: "none" } }, "not-installed"],
    [{ probe: { token: false } }, "no-token"],
    [{ token: null }, "state-absent"],
    [{ token: { effectiveState: "expired" } }, "state-expired"],
    [{ token: { state: "revoked" } }, "state-revoked"],
    [{ token: { labels: { pool: "deploy" } } }, "labels-changed"],
    [{ servers: [] }, "no-server-token"],
  ];
  for (const [change, reason] of cases) {
    const { s, rt, ops } = updatable(change);
    const e = await update(s, rt).then(() => null, (e) => e);
    assert(e instanceof Error, reason);
    assert(e.message.endsWith(reason), e.message);
    assertEquals(ops, []);
  }
});

Deno.test("worker: an update whose download fails leaves the worker running, one still draining is on record", async () => {
  const failed = updatable({ replies: { binary: { error: "download" } } });
  const e = await update(failed.s, failed.rt).then(() => null, (e) => e);
  assertMatch(String(e), /binary failed: download/);
  assertEquals(failed.ops, ["version", "binary"]);

  const slow = updatable({ replies: { stop: { stop: "stopping" } } });
  const d = await update(slow.s, slow.rt).then(() => null, (e) => e);
  assert(d instanceof RecordedFailure);
  assertEquals([d.record.phase, d.record.ok, d.record.reason], [
    "updated",
    false,
    "still-draining",
  ]);
  assert(!slow.ops.includes("start"));
});

const OLD = "20261201.000000.0-sha.00000001";
const NEW = "20270101.000000.0-sha.00000002";
const LATER = "20270202.000000.0-sha.00000003";
const pinned = (version: string) => ({
  version,
  url: "https://artifacts.example.com/" + version + ".tar.gz",
  archiveSize: 10,
  archive: "a".repeat(64),
  binarySize: 20,
  binary: createHash("sha256").update(version).digest("hex"),
});

Deno.test("worker: update never downgrades unasked, and says what to do", async () => {
  const { s, rt, ops } = updatable({ has: LATER });
  const e = await update(s, rt).then(() => null, (e) => e);
  assertMatch(String(e), /newer than .*version=stable.*allowDowngrade=true/);
  assertEquals(ops, ["version"]);
  const done = await update(s, rt, { allowDowngrade: true });
  assertEquals(done.summary.previousVersion, LATER);
  assertEquals(done.summary.changed, true);

  // A named release too, and before its archive is downloaded.
  const named = updatable({ has: LATER });
  named.rt.releases = {
    find: (_n, _ms, platform) =>
      Promise.resolve({ version: NEW, archive: "a".repeat(64), platform }),
    pin: () => Promise.reject(new Error("downloaded")),
  };
  const n = await update(named.s, named.rt, { version: "stable" })
    .then(() => null, (e) => e);
  assertMatch(String(n), /newer than 20270101/);
  assertEquals(named.ops, ["version"]);
  assert(olderThan(OLD, NEW) && !olderThan(NEW, NEW) && !olderThan(NEW, OLD));
});

Deno.test("worker: a release chosen by name is kept for the next methods until the definition's changes", async () => {
  const { s, rt } = updatable({ has: OLD });
  let finds = 0;
  rt.releases = {
    find: (name, _ms, platform) => {
      finds++;
      assert(name === "stable" || name === NEW, name);
      return Promise.resolve({
        version: NEW,
        archive: "a".repeat(64),
        platform,
      });
    },
    pin: (found) => Promise.resolve(pinned(found.version)),
  };
  const store = new Map<string, unknown>();
  const said: string[] = [];
  const model = workerModel(() => rt);
  const context = (globalArgs: unknown) => ({
    globalArgs,
    definition: { name: "build-1" },
    readModelData: () => Promise.resolve([]),
    readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
    writeResource: (spec: string, name: string, data: unknown) => {
      const schema = model.resources[spec as "worker" | "release"].schema;
      store.set(name, schema.parse(data));
      return Promise.resolve({ name });
    },
    logger: {
      info: (m: string, v: Record<string, unknown>) =>
        said.push(m.replace(/\{(\w+)\}/g, (_, k) => String(v[k]))),
      error: (m: string) => said.push(m),
    },
  });
  // As swamp calls it: the global arguments come along with the method's own.
  const ran = await model.methods.update.execute(
    model.methods.update.arguments.parse({ ...s, version: "stable" }),
    context(s),
  );
  assertEquals(ran.dataHandles.map((h) => h.name), [
    "release-w1",
    "updated-w1",
  ]);
  assert(said.includes("Updating build-1 from swamp " + OLD + " to " + NEW));
  assert(said.includes("update of build-1 is done"), said.join("|"));
  assert(!said.some((l) => /\{|undefined/.test(l)), said.join("|"));
  const installed = async (globalArgs: unknown) => {
    await model.methods.health.execute({}, context(globalArgs));
    const r = store.get("health-w1") as {
      release: string;
      summary: Record<string, unknown>;
    };
    return [r.release, r.summary.installed];
  };
  assertEquals(await installed(s), [NEW, true]);
  const looked = finds;
  // Nothing named: the chosen one stays, and nothing is looked up.
  await model.methods.update.execute({}, context(s));
  assertEquals(finds, looked);
  assertEquals(
    (store.get("updated-w1") as { summary: { changed: boolean } }).summary
      .changed,
    false,
  );
  // The definition names another: that one counts.
  assertEquals(await installed({ ...s, release: pinned(LATER) }), [
    LATER,
    false,
  ]);
});

/** A tar.gz with one file, as swamp's archives are. */
async function archiveOf(name: string, content: Uint8Array) {
  const tar = new Uint8Array(
    512 + Math.ceil(content.length / 512) * 512 + 1024,
  );
  const put = (text: string, at: number) =>
    tar.set(new TextEncoder().encode(text), at);
  put(name, 0);
  put(content.length.toString(8).padStart(11, "0"), 124);
  put("0", 156);
  tar.set(content, 512);
  return new Uint8Array(
    await new Response(
      new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
}

Deno.test("worker: a release is pinned from the store's checksum and its own archive", async () => {
  const sha = (data: Uint8Array) =>
    createHash("sha256").update(data).digest("hex");
  const binary = crypto.getRandomValues(new Uint8Array(3000));
  const good = await archiveOf("swamp", binary);
  const store = (archive: Uint8Array<ArrayBuffer>, sum = sha(archive)) =>
    artifactStore((url) => {
      const u = String(url);
      if (u.includes(LATER)) {
        return Promise.resolve(new Response("", { status: 404 }));
      }
      return Promise.resolve(
        new Response(
          u.endsWith(".sha256")
            ? `${sum}  swamp-${NEW}-binary-linux-x86_64.tar.gz\n`
            : archive,
        ),
      );
    });
  const source = store(good);
  const found = await source.find("stable", 1000, "linux-x86_64");
  assertEquals(found, {
    version: NEW,
    archive: sha(good),
    platform: "linux-x86_64",
  });
  const release = await source.pin(found, 1000);
  assertEquals(
    [release.version, release.archiveSize, release.binarySize, release.binary],
    [NEW, good.length, binary.length, sha(binary)],
  );
  assert(release.url.includes("/" + NEW + "/"));

  const why = (p: Promise<unknown>) =>
    p.then(() => "nothing", (e) => String(e.message));
  // The checksum file of another platform or build, no build, bad archives.
  assertMatch(
    await why(source.find("stable", 1000, "linux-aarch64")),
    /not understood/,
  );
  assertMatch(
    await why(source.find(OLD, 1000, "linux-x86_64")),
    /not understood/,
  );
  assertMatch(
    await why(source.find(LATER, 1000, "linux-x86_64")),
    /no such swamp release/,
  );
  const other = store(good, "0".repeat(64));
  assertMatch(
    await why(
      other.pin(await other.find("stable", 1000, "linux-x86_64"), 1000),
    ),
    /not its checksum's/,
  );
  const odd = store(await archiveOf("other", binary));
  assertMatch(
    await why(odd.pin(await odd.find("stable", 1000, "linux-x86_64"), 1000)),
    /does not hold swamp/,
  );
  const cut = store(good.slice(0, good.length / 2));
  assertMatch(
    await why(cut.pin(await cut.find("stable", 1000, "linux-x86_64"), 1000)),
    /did not finish|cut short/,
  );
  const down = artifactStore(() => Promise.reject(new Error("offline")));
  assertMatch(
    await why(down.find("stable", 1000, "linux-x86_64")),
    /cannot be reached/,
  );
});

Deno.test("worker: a release has an archive per platform", () => {
  for (const platform of ["linux-aarch64", "darwin-aarch64"] as const) {
    const url = archiveUrl(NEW, platform);
    assertEquals(
      url,
      `https://artifacts.swamp-club.com/swamp/${NEW}/binary/${
        platform.replace("-", "/")
      }/swamp-${NEW}-binary-${platform}.tar.gz`,
    );
    assertEquals(releasePlatform({ url }), platform);
  }
  assertEquals(
    releasePlatform({ url: "https://mirror.example.com/swamp.tar.gz" }),
    "linux-x86_64",
  );
});

Deno.test("worker: on an aarch64 machine the same version's own archive is used and kept", async () => {
  const { s, rt, ops } = updatable({ probe: { arch: "aarch64" } });
  const asked: [string, Platform][] = [];
  const chosen: string[] = [];
  rt.releases = {
    find: (name, _ms, platform) => {
      asked.push([name, platform]);
      return Promise.resolve({
        version: name,
        archive: "a".repeat(64),
        platform,
      });
    },
    pin: (f) =>
      Promise.resolve({
        ...pinned(f.version),
        url: archiveUrl(f.version, f.platform),
      }),
  };
  rt.choose = (r) => {
    chosen.push(r.url);
    return Promise.resolve();
  };
  const done = await update(s, rt);
  assertEquals(done.summary.changed, true);
  assertEquals(asked, [[s.release.version, "linux-aarch64"]]);
  assertEquals(chosen, [archiveUrl(s.release.version, "linux-aarch64")]);
  assert(ops.includes("binary"));
  // No swamp for it: nothing is changed.
  const odd = updatable({ probe: { arch: "riscv64" } });
  const e = await update(odd.s, odd.rt).then(() => null, (e) => e);
  assertMatch(String(e), /probe failed: arch/);
  assertEquals(odd.ops, []);
});

Deno.test("worker: a swamp newer than the member's serve is refused before anything changes", async () => {
  for (const version of [LATER, "stable"]) {
    const { s, rt, ops } = updatable({ has: OLD, member: NEW });
    rt.releases = {
      find: (_n, _ms, platform) =>
        Promise.resolve({
          version: LATER,
          archive: "a".repeat(64),
          platform,
        }),
      pin: () => Promise.reject(new Error("downloaded")),
    };
    const e = await update(s, rt, { version }).then(() => null, (e) => e);
    assertMatch(String(e), /newer than the member's serve.*update the serve/);
    assertEquals(ops, []);
  }
  // A serve that was not restarted after its own update counts as older.
  const { s, rt, ops } = updatable();
  const exec = rt.remote.exec;
  rt.remote.exec = (t, argv, ms, o) =>
    argv[3] === "swamp-worker-member" && argv[4] === "version"
      ? Promise.resolve(JSON.stringify({ version: LATER, stale: true }))
      : exec(t, argv, ms, o);
  const e = await update(s, rt).then(() => null, (e) => e);
  assertMatch(String(e), /restart it first/);
  assertEquals(ops, []);
});
