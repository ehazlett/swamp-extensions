import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult } from "../_lib/command.ts";
import { fakeMac, type FakeOptions, MACOS } from "./_lib/fake_testing.ts";
import {
  connectArgs,
  enrollment,
  guestPlist,
  guestUnit,
  workerPaths,
} from "./_lib/worker.ts";
import {
  type GlobalArgs,
  guestLabels,
  model,
  type WorkerRecord,
  WorkerSchema,
} from "./vm.ts";

const IMAGE = "ghcr.io/cirruslabs/macos-sequoia-base:latest";
const VERSION = "20261112.171308.0-sha.1bffe9bc";
const URL = "wss://swamp.example.com/workers/";
const TOKEN = "build-01.s3cr3t-enrollment";
const SERVER = "proxy.s3cr3t-server";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const no = (code = 1, stderr = ""): CommandResult => ({
  code,
  stdout: "",
  stderr,
});

/**
 * A guest that answers the worker's scripts: swamp absent until installed,
 * files kept by path, and a service whose log says `outcome` when started.
 */
function guest(outcome = 'Enrolled as "build-01"') {
  const files = new Map<string, string>();
  const scripts: string[] = [];
  const st = { installed: false, running: false, starts: 0, log: "" };
  const handle = (argv: string[], stdin?: string): CommandResult => {
    if (argv[0] === "true") return ok();
    if (argv[0] !== "/bin/sh") return ok();
    const [, , script, , ...a] = argv;
    scripts.push(script);
    if (script.startsWith('printf "%s')) {
      return ok("/Users/admin\n501\nadmin\n");
    }
    if (script.startsWith('[ -x "$1" ]')) {
      return st.installed ? ok(`swamp ${VERSION}\n`) : no();
    }
    if (script.includes("curl -fsSL")) {
      assertEquals(a, [
        "/Users/admin/.local/bin",
        VERSION,
        "https://swamp-club.com/install.sh",
      ]);
      st.installed = true;
      return ok();
    }
    if (script === '"$1" --version') return ok(`swamp ${VERSION}\n`);
    if (script.startsWith("umask 077") || script.startsWith("t=$(mktemp)")) {
      const same = files.get(a[0]) === stdin;
      files.set(a[0], stdin!);
      return ok(same ? "same\n" : "changed\n");
    }
    if (
      script.includes("launchctl bootstrap") ||
      script.includes("systemctl daemon-reload")
    ) {
      const restart = a[script.includes("launchctl") ? 2 : 1] === "1";
      if (restart || !st.running) {
        st.running = true;
        st.starts++;
        st.log = `Connecting...\n${outcome}\n`;
      }
      return ok();
    }
    if (script.startsWith("tail -c")) return ok(st.log);
    if (script.includes("bootout") && !script.includes("rm -f")) {
      st.running = false;
      return ok();
    }
    if (script.startsWith("sudo -n systemctl stop")) {
      st.running = false;
      return ok();
    }
    if (script.startsWith("gone=1")) {
      const was = st.running;
      st.running = false;
      return ok(was ? "0\n" : "1\n");
    }
    return no(127, `unexpected script ${script}`);
  };
  return { files, scripts, st, handle };
}

function ctx(args: Record<string, unknown> = {}) {
  const workers: WorkerRecord[] = [];
  const info: string[] = [];
  return {
    workers,
    info,
    context: {
      globalArgs: model.globalArguments.parse({
        image: IMAGE,
        worker: "mac-mini",
        ...args,
      }) as GlobalArgs,
      definition: { name: "build-01" },
      logger: {
        info: (m: string) => void info.push(m),
        warning() {},
      },
      writeResource: (
        spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        if (spec === "worker") workers.push(WorkerSchema.parse(data));
        return Promise.resolve({ name: inst });
      },
    },
  };
}

type Method = keyof typeof model.methods;
function run(
  m: Method,
  a: Record<string, unknown>,
  mac: ReturnType<typeof fakeMac>,
  c: ReturnType<typeof ctx>,
) {
  return (model.methods[m].execute as (
    a: unknown,
    c: unknown,
  ) => Promise<unknown>)(
    { ...model.methods[m].arguments.parse(a), _host: mac.host },
    c.context,
  );
}

async function runningVm(g: ReturnType<typeof guest>, opts: FakeOptions = {}) {
  const mac = fakeMac({ guest: g.handle, ...opts });
  const c = ctx();
  // The fake names VMs after the behavior.
  await run("create", {}, mac, c);
  await run("start", {}, mac, c);
  return mac;
}

const CONNECT = {
  url: URL,
  token: TOKEN,
  serverToken: SERVER,
  swampVersion: VERSION,
  labels: { pool: "ios" },
};

Deno.test("connectWorker installs swamp and runs an enrolled worker in a macOS guest", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  const p = workerPaths("/Users/admin");
  assertEquals(g.files.get(p.token), TOKEN);
  assertEquals(g.files.get(p.serverToken), SERVER);
  const plist = g.files.get(p.plist)!;
  assertStringIncludes(plist, "<string>--server-token-file</string>");
  assertStringIncludes(plist, "<string>tart-host=mac-mini</string>");
  assertStringIncludes(plist, "<string>pool=ios</string>");
  const w = c.workers[0];
  assertEquals(
    [w.connected, w.name, w.tokenName, w.os, w.service.kind, w.swampInstalled],
    [true, "build-01", "build-01", "darwin", "launchd", true],
  );
  assertEquals(w.labels, {
    tart: "guest",
    os: "macos",
    "tart-host": "mac-mini",
    "tart-vm": "build-01",
    pool: "ios",
  });
});

Deno.test("tokens reach the guest on standard input, never as arguments or in records", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  for (const secret of ["s3cr3t-enrollment", "s3cr3t-server"]) {
    assert(!mac.calls.some((x) => x.includes(secret)), "in an argument");
    assert(!g.scripts.some((x) => x.includes(secret)), "in a script");
    assert(!JSON.stringify(c.workers).includes(secret), "in a record");
  }
});

Deno.test("token arguments are marked sensitive", () => {
  const shape = model.methods.connectWorker.arguments.shape;
  for (const k of ["token", "serverToken"] as const) {
    const meta = (shape[k] as { meta(): unknown }).meta() as
      | { sensitive?: boolean }
      | undefined;
    assertEquals(meta?.sensitive, true, k);
  }
});

Deno.test("connectWorker again with nothing changed leaves the worker running", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", CONNECT, mac, c);
  assertEquals(
    [g.st.starts, c.workers[1].changed, c.workers[1].swampInstalled],
    [
      1,
      false,
      false,
    ],
  );
  await run("connectWorker", { ...CONNECT, labels: { pool: "mac" } }, mac, c);
  assertEquals([g.st.starts, c.workers[2].changed], [2, true]);
});

Deno.test("a Linux guest's worker is a systemd unit run as the agent's user", async () => {
  const g = guest();
  const mac = await runningVm(g, {
    images: { [IMAGE]: { ...MACOS, os: "linux" } },
  });
  const c = ctx();
  await run(
    "connectWorker",
    { url: URL, token: TOKEN, swampVersion: VERSION },
    mac,
    c,
  );
  const unit = g.files.get("/etc/systemd/system/swamp-worker.service")!;
  assertStringIncludes(unit, "User=admin\n");
  assertStringIncludes(unit, '"--label" "os=linux"');
  assert(!unit.includes("--server-token-file"));
  assertEquals([c.workers[0].service.kind, c.workers[0].labels.os], [
    "systemd",
    "linux",
  ]);
});

Deno.test("a refused token fails at once, saying why, and stops the service", async () => {
  const g = guest(
    "Worker stopped: Enrollment token 'build-01': enrollment allowance exhausted",
  );
  const mac = await runningVm(g);
  const t0 = mac.host.now().getTime();
  await assertRejects(
    () => run("connectWorker", CONNECT, mac, ctx()),
    Error,
    "worker stopped: Enrollment token 'build-01': enrollment allowance exhausted",
  );
  assert(mac.host.now().getTime() - t0 < 10_000);
  assertEquals(g.st.running, false);
});

Deno.test("disconnectWorker needs confirm, then removes the worker", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await assertRejects(
    () => run("disconnectWorker", {}, mac, c),
    Error,
    "confirm: true",
  );
  await run("disconnectWorker", { confirm: true }, mac, c);
  assertEquals([c.workers[1].connected, c.workers[1].changed], [false, true]);
  assert(c.info.some((m) => m.includes("revoke its token")));
  await run("disconnectWorker", { confirm: true }, mac, c);
  assertEquals(c.workers[2].changed, false);
});

Deno.test("connectWorker refuses bad URLs and tokens before touching the guest", () => {
  const args = model.methods.connectWorker.arguments;
  assert(!args.safeParse({ url: "https://x/", token: TOKEN }).success);
  assert(!args.safeParse({ url: URL, token: "no-secret" }).success);
  assert(!args.safeParse({ url: `${URL}" --evil`, token: TOKEN }).success);
  assert(
    !args.safeParse({ url: URL, token: TOKEN, labels: { "-x": "y" } }).success,
  );
});

Deno.test("guestLabels puts given labels over the defaults", () => {
  assertEquals(guestLabels("vm1", "linux", undefined, { os: "ubuntu" }), {
    tart: "guest",
    os: "ubuntu",
    "tart-vm": "vm1",
  });
});

Deno.test("the worker's log tells enrolled from stopped, latest first", () => {
  assertEquals(enrollment('Enrolled as "a"\nWorker stopped: revoked\n'), {
    name: null,
    stopped: "revoked",
  });
  assertEquals(enrollment('Worker stopped: x\nEnrolled as "b"\n'), {
    name: "b",
    stopped: null,
  });
  assertEquals(enrollment("Connecting...\n"), { name: null, stopped: null });
});

Deno.test("systemd arguments are quoted; the plist is XML-escaped", () => {
  const u = { home: '/home/ad"min', uid: 1000, user: "admin" };
  const w = { url: URL, labels: { a: "b" }, serverToken: true };
  assertStringIncludes(guestUnit(u, w), '"/home/ad\\"min/.local/bin/swamp"');
  assertStringIncludes(
    guestPlist(u, w),
    "/home/ad&quot;min/.swamp-worker/token",
  );
  assertEquals(connectArgs(workerPaths("/h"), w).slice(0, 3), [
    "worker",
    "connect",
    URL,
  ]);
});
