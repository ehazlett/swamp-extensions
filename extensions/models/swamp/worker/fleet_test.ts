// Adopted workers and rollouts over them, offline: machines are objects here,
// and the adopted script runs for real against stand-in service managers.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { createHash } from "node:crypto";
import { adoptScript } from "./adopt_script.ts";
import {
  fleetModel,
  type FleetSettingsInput,
  oneLine,
  rollout,
  rolloutSample,
} from "./fleet.ts";
import { memberScript } from "./member_script.ts";
import { archiveUrl } from "./release.ts";
import {
  connect,
  drain,
  health,
  install,
  update,
  type WorkerRuntime,
  workerSettings,
} from "./worker.ts";

const OLD = "20261201.000000.0-sha.00000001";
const NEW = "20270101.000000.0-sha.00000002";
const LATER = "20270202.000000.0-sha.00000003";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const key =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwoJqEX+UZOwlWOAVLsIOmK7W/7GW6ial4Ob2Xj245I";
const target = (host: string, user = "root") => ({
  address: "192.0.2.7",
  port: 22,
  user,
  hostKey: key,
  hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
  key: { vault: "fleet", key: host + "-key" },
  fleet: "fleet",
  host,
});
const member = {
  target: target("serve"),
  account: "swamp",
  server: false as const,
  envFile: "/var/lib/swamp-serve/etc/api.key",
};
const linux = { unit: "swamp-worker-example", dir: "/root/.swamp-worker/main" };
const fleet = (...names: string[]): FleetSettingsInput => ({
  member,
  url: "wss://swamp.example.com",
  workers: names.map((name) => ({
    name,
    target: target(name + "-host"),
    adopt: linux,
  })),
});
const one = (name: string) => {
  const { workers: [w], ...shared } = fleet(name);
  return { ...shared, ...w };
};

interface Machine {
  os: string;
  arch: string;
  version: string;
  running: string | null;
  status: string;
  enrolled: number;
  dispatches: string[];
  labels: Record<string, string>;
  /** What an operation answers in place of doing its work. */
  replies: Record<string, unknown>;
  ops: string[];
}

/** A serve and its adopted workers. */
function world(names: string[], serve = NEW) {
  const machines: Record<string, Machine> = {};
  for (const name of names) {
    machines[name] = {
      os: "Linux",
      arch: "x86_64",
      version: OLD,
      running: OLD,
      status: "idle",
      enrolled: 1,
      dispatches: [],
      labels: { host: name },
      replies: {},
      ops: [],
    };
  }
  const pins: string[] = [];
  const memberOps: string[] = [];
  const later = new Date(Date.now() + 3600000).toISOString();
  const machineId = "0f0e0d0c-0000-4000-8000-000000000001";
  const rt: WorkerRuntime = {
    pollMs: 1,
    remote: {
      verify: () => Promise.resolve(),
      copy: () => Promise.reject(new Error("a file was written")),
      exec(t, argv) {
        const reply = (v: unknown) => Promise.resolve(JSON.stringify(v));
        const [, , script, who, op, ...args] = argv;
        if (who === "swamp-worker-member") {
          memberOps.push(op);
          const each = <T>(f: (name: string, m: Machine) => T) =>
            Object.entries(machines).map(([n, m]) => f(n, m));
          if (op === "version") return reply({ version: serve, stale: false });
          if (op === "workers") {
            return reply({
              workers: each((name, m) => ({
                name,
                status: m.status,
                labels: m.labels,
                enrolledAt: String(m.enrolled),
                activeDispatchIds: m.dispatches,
              })),
            });
          }
          if (op === "servers") {
            return reply(each((name) => ({
              name: "worker-" + name,
              state: "active",
              principalId: "worker:" + name,
              expiresAt: later,
            })));
          }
          return reply(each((name, m) => ({
            name,
            state: "enrolled",
            expiresAt: later,
            labels: m.labels,
            bindings: [{ machineId }],
          })));
        }
        assertEquals(script, adoptScript);
        const m = machines[t.host.replace(/-host$/, "")];
        const given = args.slice(3);
        m.ops.push(op);
        if (m.replies[op]) return reply(m.replies[op]);
        if (op === "probe") {
          return reply({
            os: m.os,
            arch: m.arch,
            uid: 0,
            binary: sha(m.version),
            unit: sha("unit"),
            unitPath: "/etc/systemd/system/" + args[1] + ".service",
            token: true,
            serverToken: true,
            machineId,
            active: m.running ? "active" : "inactive",
            current: m.running === m.version,
          });
        }
        if (op === "version") return reply({ version: m.version });
        if (op === "binary") {
          m.version = given[5];
          return reply({ binary: "installed" });
        }
        if (op === "restart") {
          const was = m.running;
          m.running = m.version;
          m.status = "idle";
          m.enrolled++;
          return reply({ restart: was ? "restarted" : "started" });
        }
        if (op === "stop") {
          m.running = null;
          m.status = "disconnected";
          return reply({ stop: "stopped" });
        }
        return Promise.reject(new Error(op));
      },
    },
    deliver: () => Promise.reject(new Error("a file was written")),
    capture: () => Promise.reject(new Error("a secret was read")),
    secret: () => Promise.reject(new Error("no vault")),
    releases: {
      find: (name, _ms, platform) =>
        Promise.resolve({
          version: name === "stable" ? LATER : name,
          archive: "a".repeat(64),
          platform,
        }),
      pin: (f) => {
        pins.push(f.platform);
        return Promise.resolve({
          version: f.version,
          url: archiveUrl(f.version, f.platform),
          archiveSize: 10,
          archive: f.archive,
          binarySize: 20,
          binary: sha(f.version),
        });
      },
    },
  };
  return { machines, rt, pins, memberOps };
}

const failure = (p: Promise<unknown>) =>
  p.then(() => "nothing", (e) => String(e.message));

Deno.test("adopted: update replaces the binary only, restarts once, and follows the serve's version", async () => {
  const { machines, rt } = world(["a"]);
  const done = await update(one("a"), rt);
  assertEquals([done.phase, done.ok, done.release], ["updated", true, NEW]);
  assertEquals(
    [done.summary.binary, done.summary.start, done.summary.bound],
    ["installed", "restarted", true],
  );
  assertEquals(done.files, [{
    path: "/etc/systemd/system/swamp-worker-example.service",
    sha256: sha("unit"),
  }]);
  assertEquals(done.secrets, []);
  assertEquals(machines.a.ops, [
    "probe",
    "version",
    "binary",
    "restart",
    "probe",
  ]);
  machines.a.ops = [];
  const again = await update(one("a"), rt);
  assertEquals(
    [again.summary.changed, again.summary.start],
    [false, "unchanged"],
  );
  assertEquals(machines.a.ops, ["probe", "version", "probe"]);
});

Deno.test("adopted: a worker left on the binary from before is restarted, and one that drains is not signalled again", async () => {
  const { machines, rt } = world(["a"]);
  machines.a.version = NEW;
  const exec = rt.remote.exec;
  const signals: string[] = [];
  rt.remote.exec = (t, argv, ms, o) => {
    if (argv[4] === "restart") signals.push(argv.at(-1)!);
    return exec(t, argv, ms, o);
  };
  assertEquals((await update(one("a"), rt)).summary.start, "restarted");
  machines.a.running = OLD;
  machines.a.status = "draining";
  await update(one("a"), rt);
  assertEquals(signals, ["yes", "no"]);
});

Deno.test("adopted: a worker that does not come back as it was fails, on record", async () => {
  for (
    const [change, reason] of [
      [{ restart: { restart: "stopping" } }, "still-draining"],
      [{ binary: { error: "archive-digest" } }, "archive-digest"],
    ] as const
  ) {
    const { machines, rt } = world(["a"]);
    machines.a.replies = change;
    assertMatch(await failure(update(one("a"), rt)), new RegExp(reason));
  }
});

Deno.test("adopted: methods that would write its files refuse, drain and health work", async () => {
  const { machines, rt } = world(["a"]);
  for (const method of [install, connect]) {
    assertMatch(await failure(method(one("a"), rt)), /adopted worker has only/);
  }
  assertEquals(machines.a.ops, []);
  const h = await health(one("a"), rt);
  assertEquals(
    [h.summary.healthy, h.summary.version, h.summary.current, h.release],
    [true, OLD, true, OLD],
  );
  const drained = await drain(one("a"), rt);
  assertEquals([drained.summary.stop, drained.release], ["stopped", OLD]);
  // Its version is for the record only.
  machines.a.replies = { version: { error: "operation" } };
  assertEquals((await drain(one("a"), rt)).release, "unknown");
});

Deno.test("adopted: drain signals once, not a worker that drains already, and works without the serve", async () => {
  const { machines, rt } = world(["a"]);
  const exec = rt.remote.exec;
  const signals: string[] = [];
  let serve = true;
  rt.remote.exec = (t, argv, ms, o) => {
    if (argv[4] === "stop") signals.push(argv.at(-1)!);
    if (argv[3] === "swamp-worker-member" && !serve) {
      return Promise.reject(new Error("no serve"));
    }
    return exec(t, argv, ms, o);
  };
  machines.a.replies = { stop: { stop: "stopping" } };
  assertMatch(await failure(drain(one("a"), rt)), /still-draining/);
  machines.a.status = "draining";
  machines.a.replies = {};
  await drain(one("a"), rt);
  serve = false;
  await drain(one("a"), rt);
  assertEquals(signals, ["yes", "no", "yes"]);
});

Deno.test("adopted: settings take root or sudo for a unit, and the login user for a launchd job", async () => {
  const as = (user: string, adopt: Record<string, unknown>) =>
    failure(
      health(
        { ...one("a"), target: target("a-host", user), adopt },
        world(["a"]).rt,
      ),
    );
  const job = { ...linux, manager: "launchd" };
  assertEquals(await as("root", linux), "nothing");
  assertEquals(await as("admin", { ...linux, sudo: true }), "nothing");
  assertEquals(await as("admin", job), "nothing");
  assertMatch(await as("admin", linux), /user/);
  assertMatch(await as("root", job), /user/);
  assertMatch(await as("admin", { ...job, sudo: true }), /user/);
  // A worker of ours needs the CA.
  const { adopt: _, ...own } = one("a");
  assertMatch(
    await failure(health(own, world(["a"]).rt)),
    /settings failed: ca/,
  );
  for (
    const server of ["https://192.0.2.1:9443", "http://swamp.example.com"]
  ) {
    assert(
      !workerSettings.safeParse({
        ...one("a"),
        member: { ...member, server },
      }).success,
      server,
    );
  }
  assert(
    workerSettings.safeParse({
      ...one("a"),
      member: {
        ...member,
        server: "https://swamp.example.com:9443",
        caCert: false,
      },
    }).success,
  );
});

Deno.test("rollout: the second of three fails: it stops, the third is not touched, the record names it", async () => {
  const { machines, rt } = world(["a", "b", "c"]);
  machines.b.replies = { binary: { error: "download" } };
  const written: [string, Record<string, unknown>][] = [];
  const model = fleetModel(() => rt);
  const error = await failure(
    model.methods.rollout.execute({}, {
      globalArgs: fleet("a", "b", "c"),
      definition: { name: "fleet" },
      readModelData: () => Promise.resolve([]),
      writeResource: (spec, name, data) => {
        written.push([
          spec,
          model.resources[spec as "rollout"].schema.parse(data),
        ]);
        return Promise.resolve({ name });
      },
    }),
  );
  assertMatch(error, /stopped at b on b-host: binary: download/);
  assertEquals(written.map(([spec]) => spec), ["rollout", "sample"]);
  const record = written[0][1];
  assertEquals(record.failed, {
    worker: "b",
    host: "b-host",
    reason: "binary: download",
  });
  assertEquals(
    (record.workers as { outcome: string }[]).map((w) => w.outcome),
    ["updated", "failed", "not-reached"],
  );
  assertEquals(machines.c.ops, []);
  const status = written[1][1].status as Record<string, unknown>[];
  assertEquals(status.map((s) => s.state), ["crit", "ok", "crit", "unknown"]);
  assertEquals(status[0].detail, "b on b-host: binary: download");
});

Deno.test("rollout: workers away or at work are skipped when asked, and else fail or drain", async () => {
  const names = ["a", "b", "c"];
  const { machines, rt } = world(names);
  machines.a.status = "disconnected";
  machines.b.status = "busy";
  machines.b.dispatches = ["d1"];
  const strict = await rollout(fleet(...names), rt);
  assertEquals(strict.failed?.worker, "a");
  assertEquals(machines.b.ops, []);
  const lenient = await rollout(fleet(...names), rt, {
    skipDisconnected: true,
    skipBusy: true,
  });
  assertEquals(
    lenient.workers.map((w) => [w.outcome, w.reason]),
    [["skipped", "not-connected"], ["skipped", "busy"], ["updated", undefined]],
  );
  assertEquals([lenient.ok, lenient.version], [true, NEW]);
  assertEquals([...machines.a.ops, ...machines.b.ops], []);
  // A skipped worker clears no alert.
  assertEquals(
    rolloutSample(lenient, "fleet").status?.map((s) => s.state),
    ["ok", "unknown", "unknown", "ok"],
  );
  const drained = await rollout(fleet("b", "c"), rt);
  assertEquals(
    drained.workers.map((w) => w.outcome),
    ["updated", "unchanged"],
  );
});

Deno.test("rollout: a version newer than the serve's is refused before any worker is looked at", async () => {
  for (const version of [LATER, "stable"]) {
    const { machines, rt, memberOps } = world(["a", "b"]);
    const record = await rollout(fleet("a", "b"), rt, { version });
    assertEquals([record.ok, record.failed], [false, null]);
    assertMatch(record.reason!, /newer than the member's serve/);
    assertEquals(record.workers.map((w) => w.outcome), [
      "not-reached",
      "not-reached",
    ]);
    assertEquals([...machines.a.ops, ...machines.b.ops], []);
    assertEquals(memberOps, ["version"]);
  }
});

Deno.test("rollout: each platform's archive is read once", async () => {
  const names = ["a", "b", "c", "d"];
  const { machines, rt, pins } = world(names);
  for (const n of ["c", "d"]) machines[n].arch = "aarch64";
  const record = await rollout(fleet(...names), rt);
  assert(record.ok);
  assertEquals(pins, ["linux-x86_64", "linux-aarch64"]);
});

const run = async (argv: string[], env: Record<string, string> = {}) => {
  const out = await new Deno.Command(argv[0], {
    args: argv.slice(1),
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    ok: out.success,
    out: new TextDecoder().decode(out.stdout),
    err: new TextDecoder().decode(out.stderr),
  };
};

Deno.test("fleet: a script goes as one-line arguments and gets its own", async () => {
  const script = "set -eu\n# " + "x".repeat(9000) +
    '\nprintf \'%s|\' "$0" "$@"\n';
  const argv = oneLine(["/bin/sh", "-c", script, "name", "a", "b c"]);
  assert(argv.every((a) => a.length <= 4096 && !a.includes("\n")));
  assertEquals((await run(argv)).out, "name|a|b c|");
  const adopt = oneLine(["/bin/sh", "-c", adoptScript, "swamp-worker", "x"]);
  assert(adopt.length <= 60, String(adopt.length));
});

Deno.test("member: a serve's own repository is used with the env file's key, in no argument", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const me = (await run(["id", "-un"])).out.trim();
    await Deno.writeTextFile(
      dir + "/swamp",
      `#!/bin/sh
[ "$1" != --version ] || { echo "swamp ${NEW}"; exit 0; }
printf '{"args":"%s","key":"%s","signin":"%s"}' "$*" "$SWAMP_API_KEY" "$SWAMP_SIGNIN_TOKEN"
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      dir + "/api.key",
      'SWAMP_API_KEY="k1"\nSWAMP_SIGNIN_TOKEN=s1\n',
    );
    const ask = async (op: string, env = dir + "/api.key") =>
      JSON.parse(
        (await run([
          ...["/bin/sh", "-c", memberScript, "swamp-worker-member", op, me],
          ...[dir + "/swamp", "-", dir + "/admin", dir + "/ca"],
          ...[dir, dir, dir, "-", "-", env, dir + "/repo"],
        ])).out,
      );
    assertEquals(await ask("workers"), {
      args: `worker list --all --repo-dir ${dir}/repo --json`,
      key: "k1",
      signin: "s1",
    });
    assertEquals(await ask("workers", dir + "/none"), { error: "list" });
    assertEquals(await ask("version"), { version: NEW, stale: false });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A stand-in manager that, as Restart=always and KeepAlive do, restarts. */
async function bench(manager: "systemd" | "launchd") {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  for (const d of ["/fakes", "/w", "/w/bin", "/w/cache", "/state"]) {
    await Deno.mkdir(dir + d);
  }
  const program = async (path: string, text: string) =>
    await Deno.writeTextFile(path, "#!/bin/sh\n" + text, { mode: 0o755 });
  const swamp = (version: string) =>
    `[ "$1" != --version ] || { echo "swamp ${version}"; exit 0; }
trap 'echo drained >> ${dir}/state/log; exit 0' TERM
while :; do sleep 0.1; done
`;
  await program(dir + "/w/bin/swamp", swamp(OLD));
  await Deno.writeTextFile(dir + "/w/token", "t\n");
  await Deno.writeTextFile(dir + "/w/server-token", "s\n");
  await Deno.writeTextFile(dir + "/w/cache/machine-id", "0a-1b\n");
  await Deno.writeTextFile(dir + "/unit", "as it was\n");
  const common = `s=${dir}/state
echo "$*" >> "$s/calls"
up() { p=$(cat "$s/pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null; }
go() { ${dir}/w/bin/swamp < /dev/null > /dev/null 2>&1 & echo $! > "$s/pid"; }
keep() { up || [ ! -f "$s/on" ] || go; }
`;
  await program(
    dir + "/fakes/systemctl",
    common + `case $1 in
show) keep; if up; then cat "$s/pid"; else echo 0; fi ;;
start) touch "$s/on"; up || go ;;
stop) rm -f "$s/on"; up && kill "$p"; exit 0 ;;
esac
`,
  );
  await program(
    dir + "/fakes/launchctl",
    common + `case $1 in
print) [ -f "$s/on" ] || exit 113; keep; printf '\\tstate = running\\n\\tpid = %s\\n' "$(cat "$s/pid")" ;;
bootstrap) touch "$s/on"; go ;;
bootout) rm -f "$s/on"; up && kill "$p"; exit 0 ;;
esac
`,
  );
  // The release: a tar.gz of a program, for any address.
  await Deno.mkdir(dir + "/release");
  await program(dir + "/release/swamp", swamp(NEW));
  await run(["tar", "-czf", dir + "/r.tgz", "-C", dir + "/release", "swamp"]);
  await program(
    dir + "/fakes/curl",
    `while [ $# -gt 1 ]; do [ "$1" != -o ] || out=$2; shift; done
cp ${dir}/r.tgz "$out"
`,
  );
  const op = async (name: string, ...args: string[]) => {
    const r = await run([
      ...["/bin/sh", "-c", adoptScript, "swamp-worker", name, manager],
      ...["swamp-worker-example", dir + "/unit", ...args],
    ], { PATH: dir + "/fakes:/usr/bin:/bin:/usr/sbin:/sbin" });
    assert(r.ok, name + ": " + r.err);
    return JSON.parse(r.out);
  };
  const digest = async (path: string) =>
    createHash("sha256").update(await Deno.readFile(path)).digest("hex");
  const w = dir + "/w";
  return {
    dir,
    op,
    digest,
    probe: () =>
      op(
        "probe",
        ...[w + "/bin/swamp", w + "/token", w + "/server-token", w + "/cache"],
      ),
    binary: async (sum?: string) =>
      await op(
        "binary",
        "https://artifacts.example.com/r.tgz",
        sum ?? await digest(dir + "/r.tgz"),
        String((await Deno.stat(dir + "/r.tgz")).size),
        await digest(dir + "/release/swamp"),
        String((await Deno.stat(dir + "/release/swamp")).size),
        NEW,
        w + "/bin/swamp",
      ),
    log: () => Deno.readTextFile(dir + "/state/log").catch(() => ""),
    async end() {
      await op("stop", "10", "yes");
      await Deno.remove(dir, { recursive: true });
    },
  };
}

for (const manager of ["systemd", "launchd"] as const) {
  Deno.test(`adopted: the script replaces the binary and restarts a ${manager} worker by its own drain`, async () => {
    const b = await bench(manager);
    try {
      const unit = await b.digest(b.dir + "/unit");
      assertEquals((await b.probe()).active, "inactive");
      assertEquals((await b.op("restart", "10", "yes")).restart, "started");
      const before = await b.probe();
      assertEquals(
        [before.active, before.token, before.serverToken, before.machineId],
        ["active", true, true, "0a-1b"],
      );
      assertEquals(await b.binary("0".repeat(64)), { error: "archive-digest" });
      assertEquals((await b.probe()).binary, before.binary);
      assertEquals(await b.binary(), { binary: "installed" });
      assertEquals(await b.binary(), { binary: "kept" });
      assertEquals(
        (await b.op("version", b.dir + "/w/bin/swamp")).version,
        NEW,
      );
      assertEquals(await b.log(), "");
      assertEquals((await b.op("restart", "10", "yes")).restart, "restarted");
      assertEquals(await b.log(), "drained\n");
      const after = await b.probe();
      assertEquals([after.unit, after.active], [unit, "active"]);
      assertEquals(
        (await Array.fromAsync(Deno.readDir(b.dir + "/w/bin"))).map((e) =>
          e.name
        ),
        ["swamp"],
      );
      assertEquals((await b.op("stop", "10", "yes")).stop, "stopped");
      assertEquals((await b.probe()).active, "inactive");
    } finally {
      await b.end();
    }
  });
}
