import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { commandLocale, runCommand } from "../_lib/command.ts";
import {
  fakeMac,
  type FakeOptions,
  HOME,
  MACOS,
  SWAMP_BIN,
  SWAMP_VERSION,
  UID,
} from "./_lib/fake_testing.ts";
import {
  claimHostDir,
  GUEST_PATH,
  HOST_SCRIPT_PATH,
  hostShell,
  probeHostDir,
  probeSwamp,
  removeHostDir,
  removeStalePlists,
} from "./_lib/worker.ts";
import {
  type GlobalArgs,
  type HostRecord,
  HostSchema,
  type HostWorkerRecord,
  HostWorkerSchema,
  model,
} from "./host.ts";
import { model as vmModel, VmName } from "./vm.ts";

const HOME4TB = "/Volumes/4TB/tart";

function ctx(args: Record<string, unknown> = {}) {
  const written: HostRecord[] = [];
  const warnings: string[] = [];
  return {
    written,
    warnings,
    last: () => written.at(-1)!,
    context: {
      globalArgs: model.globalArguments.parse({
        worker: "mac-mini",
        ...args,
      }) as GlobalArgs,
      definition: { name: "mac-mini" },
      logger: {
        info() {},
        warning: (m: string, p?: Record<string, unknown>) =>
          void warnings.push(String(p?.problem ?? m)),
      },
      writeResource: (_s: string, n: string, d: Record<string, unknown>) => {
        written.push(HostSchema.parse(d));
        return Promise.resolve({ name: n });
      },
    },
  };
}

function run(
  m: keyof typeof model.methods,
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

function mac4tb(opts: FakeOptions = {}) {
  const mac = fakeMac(opts);
  mac.dirs.add(HOME4TB);
  return mac;
}

Deno.test("sync records the Mac, its data directory, and its VMs", async () => {
  const mac = mac4tb();
  // A running 4-vCPU, 8 GiB VM, made through the vm behavior.
  const v = {
    globalArgs: vmModel.globalArguments.parse({
      image: "ghcr.io/cirruslabs/macos-sequoia-base:latest",
      tartHome: HOME4TB,
    }),
    definition: { name: "dev" },
    logger: { info() {}, warning() {} },
    writeResource: () => Promise.resolve({ name: "vm" }),
  };
  for (const m of ["create", "start"] as const) {
    await (vmModel.methods[m].execute as (
      a: unknown,
      c: unknown,
    ) => Promise<unknown>)(
      { _host: mac.host },
      v,
    );
  }
  const c = ctx({ tartHome: HOME4TB });
  await run("sync", {}, mac, c);
  const h = c.last();
  assertEquals([h.macosVersion, h.cpus, h.memoryBytes, h.cpuBrand], [
    "26.6.2",
    28,
    103079215104,
    "Apple M3 Ultra",
  ]);
  assertEquals(h.tart, {
    path: "/opt/homebrew/bin/tart",
    installed: true,
    version: "2.22.4",
  });
  assertEquals(
    [h.tartHome.mountPoint, h.tartHome.fsType, h.tartHome.apfs],
    ["/Volumes/4TB", "apfs", true],
  );
  assertEquals(h.tartHome.freeBytes, 2994178064 * 1024);
  assertEquals(h.tartHome.volumeAccess, "ok");
  assertEquals(h.vms, {
    total: 1,
    running: 1,
    cpusRunning: MACOS.cpu,
    memoryMbRunning: MACOS.memoryMb,
    names: ["dev"],
  });
  assertEquals([h.launchd.gui, h.problems], [true, []]);
  // The probe's job is gone again.
  assert(!mac.jobs.has("dev.ehazlett.tart._probe"));
});

for (const how of ["fails", "hangs"] as const) {
  Deno.test(`sync says how to allow launchd onto a volume when tart ${how}`, async () => {
    const mac = mac4tb({ volumeDenied: how });
    const c = ctx({ tartHome: HOME4TB });
    await run("sync", {}, mac, c);
    assertEquals(c.last().tartHome.volumeAccess, "denied");
    assert(c.last().problems.some((p) => p.includes("Full Disk Access")));
    assert(!mac.jobs.has("dev.ehazlett.tart._probe"));
  });
}

Deno.test("the volume check clears a probe an earlier version left behind", async () => {
  const mac = mac4tb();
  const old = "com.ehazlett.tart._probe";
  const dir = `${mac.host.home}/Library/Application Support/com.ehazlett.tart`;
  const plist = `${dir}/launchd/${old}.plist`;
  mac.files.set(plist, "");
  mac.files.set(`${dir}/logs/_probe.log`, "");
  mac.jobs.set(old, {
    domain: "gui/501",
    plist,
    state: "running",
    pid: 77,
    lastExit: "(never exited)",
  });
  const c = ctx({ tartHome: HOME4TB });
  await run("sync", {}, mac, c);
  assertEquals(c.last().tartHome.volumeAccess, "ok");
  assert(!mac.jobs.has(old));
  assert(!mac.files.has(plist));
  assert(!mac.files.has(`${dir}/logs/_probe.log`));
});

Deno.test("sync names an unmounted volume, missing tart, and non-APFS disks", async () => {
  const c = ctx({ tartHome: "/Volumes/gone/tart" });
  await run("sync", {}, fakeMac(), c);
  assertEquals(c.last().tartHome.exists, false);
  assert(c.last().problems[0].includes("is its volume mounted"));

  const n = ctx();
  await run("sync", {}, fakeMac({ noTart: true }), n);
  assertEquals(n.last().tart.installed, false);
  assert(n.last().problems[0].includes("run install"));

  const mac = mac4tb({ fsType: "exfat" });
  const x = ctx({ tartHome: HOME4TB });
  await run("sync", { checkVolumeAccess: false }, mac, x);
  assertEquals([x.last().tartHome.apfs, x.last().tartHome.volumeAccess], [
    false,
    "notChecked",
  ]);
  assert(x.last().problems.some((p) => p.includes("not APFS")));
});

Deno.test("data in the home directory needs no access check", async () => {
  const mac = fakeMac();
  mac.dirs.add("/Users/runner/.tart");
  const c = ctx();
  await run("sync", {}, mac, c);
  assertEquals(c.last().tartHome.volumeAccess, "notNeeded");
  assert(!mac.calls.some((x) => x.includes("probe")));
});

Deno.test("install trusts the tap and installs Tart once", async () => {
  const mac = fakeMac({ noTart: true, brew: ["git"] });
  const c = ctx();
  await run("install", {}, mac, c);
  assertEquals(mac.brewCalls.map((a) => a.slice(0, 2).join(" ")), [
    "list --formula",
    "trust --formula",
    "install openai/tools/tart",
  ]);
  assertEquals([c.last().changed, c.last().tart.version], [true, "2.42.0"]);
  await run("install", {}, mac, c);
  assertEquals(c.last().changed, false);
});

Deno.test("install upgrades only when asked, and says whether it did", async () => {
  const mac = fakeMac({ brew: ["openai/tools/tart"], upgradeTo: "2.43.0" });
  const c = ctx();
  await run("install", {}, mac, c);
  assertEquals(c.last().changed, false);
  await run("install", { upgrade: true }, mac, c);
  assertEquals([c.last().changed, c.last().tart.version], [true, "2.43.0"]);
  await run("install", { upgrade: true }, mac, c);
  assertEquals(c.last().changed, false);
});

Deno.test("install refuses a Tart from another tap and a Mac without Homebrew", async () => {
  await assertRejects(
    () => run("install", {}, fakeMac({ brew: ["cirruslabs/cli/tart"] }), ctx()),
    Error,
    "brew uninstall cirruslabs/cli/tart",
  );
  await assertRejects(
    () => run("install", {}, fakeMac(), ctx()),
    Error,
    "Homebrew is not installed",
  );
});

Deno.test("host methods refuse a machine that is not an Apple silicon Mac", async () => {
  await assertRejects(
    () => run("sync", {}, fakeMac({ os: "linux" }), ctx()),
    Error,
    "Apple silicon",
  );
});

// A project's worker on the Mac itself.

const WURL = "wss://swamp.example.com/";
const WTOKEN = "sylo-mac.s3cr3t-enrollment";
const WTOKEN2 = "sylo-mac.r0tated-s3cr3t";
const WSERVER = "proxy.s3cr3t-server";
const LA = `${HOME}/Library/LaunchAgents`;
const label = (id: string) => `dev.ehazlett.tart._host-worker.${id}`;
const wdir = (id: string) => `${HOME}/.swamp-worker/${id}`;

function wctx(args: Record<string, unknown> = {}) {
  const records: HostWorkerRecord[] = [];
  const instances: string[] = [];
  const info: string[] = [];
  const warnings: string[] = [];
  return {
    records,
    instances,
    info,
    warnings,
    last: () => records.at(-1)!,
    context: {
      globalArgs: model.globalArguments.parse({
        worker: "mac-mini",
        ...args,
      }) as GlobalArgs,
      definition: { name: "mac-mini" },
      logger: {
        info: (m: string) => void info.push(m),
        warning: (m: string, p: Record<string, unknown> = {}) =>
          void warnings.push(
            m.replace(/\{(\w+)\}/g, (_, k) => String(p[k] ?? "")),
          ),
      },
      writeResource: (s: string, n: string, d: Record<string, unknown>) => {
        assertEquals(s, "worker");
        records.push(HostWorkerSchema.parse(d));
        instances.push(n);
        return Promise.resolve({ name: n });
      },
    },
  };
}

/**
 * Run a worker method on the fake Mac, then check that no token reached a
 * command line, whether the method succeeded or not. The method's own error
 * wins over the check's.
 */
async function wrun(
  m: "connectWorker" | "disconnectWorker",
  a: Record<string, unknown>,
  mac: ReturnType<typeof fakeMac>,
  c: ReturnType<typeof wctx>,
) {
  let result: unknown;
  try {
    result = await (model.methods[m].execute as (
      a: unknown,
      c: unknown,
    ) => Promise<unknown>)(
      { ...model.methods[m].arguments.parse(a), _host: mac.host },
      c.context,
    );
  } catch (e) {
    try {
      noSecretsInArgv(mac);
    } catch (leak) {
      throw new AggregateError([e, leak], `${(e as Error).message}`);
    }
    throw e;
  }
  noSecretsInArgv(mac);
  return result;
}

const connect = (extra: Record<string, unknown> = {}) => ({
  id: "sylo",
  url: WURL,
  token: WTOKEN,
  ...extra,
});

/** No token in any command line the Mac ran: they go only on stdin. */
function noSecretsInArgv(mac: ReturnType<typeof fakeMac>) {
  for (const c of mac.calls) {
    for (const t of [WTOKEN, WTOKEN2, WSERVER]) {
      assert(!c.includes(t), `a token is in a command line: ${c}`);
      assert(!c.includes(t.slice(t.indexOf(".") + 1)));
    }
  }
}

/** Every host script ran with the fixed PATH. */
function fixedPath(mac: ReturnType<typeof fakeMac>) {
  assert(mac.shCalls.length > 0);
  for (const c of mac.shCalls) {
    assertEquals(c.env.PATH, HOST_SCRIPT_PATH);
  }
}

Deno.test("host connectWorker from nothing: files, plist, labels, enrollment", async () => {
  const mac = fakeMac();
  const c = wctx();
  await wrun(
    "connectWorker",
    connect({
      concurrency: "4",
      path: "/Users/runner/.cargo/bin:/usr/bin:/bin",
    }),
    mac,
    c,
  );
  const d = wdir("sylo");
  assertEquals(mac.modes.get(d), 0o700);
  assertEquals(
    mac.files.get(`${d}/.tart-host-worker`),
    "@ehazlett/tart host worker sylo\n",
  );
  assertEquals(mac.modes.get(`${d}/.tart-host-worker`), 0o600);
  assertEquals(mac.files.get(`${d}/token`), WTOKEN);
  assertEquals(mac.modes.get(`${d}/token`), 0o600);
  assert(!mac.files.has(`${d}/server-token`));
  const plistPath = `${LA}/${label("sylo")}.plist`;
  const plist = mac.files.get(plistPath)!;
  assertEquals(mac.modes.get(plistPath), 0o600);
  assert(plist.includes(`<string>${SWAMP_BIN}</string>`));
  assert(plist.includes(`<string>${d}/token</string>`));
  assert(!plist.includes("--server-token-file"));
  assert(
    plist.includes("<string>--concurrency</string>\n\t\t<string>4</string>"),
  );
  for (
    const l of [
      "os=macos",
      "tart=host-worker",
      "tart-host=mac-mini",
      "tart-host-worker=sylo",
    ]
  ) {
    assert(plist.includes(`<string>${l}</string>`), l);
  }
  assert(
    plist.includes("<string>/Users/runner/.cargo/bin:/usr/bin:/bin</string>"),
  );
  assert(mac.agents.has(`gui/${UID}/${label("sylo")}`));
  assertEquals(mac.starts.get(label("sylo")), 1);
  const r = c.last();
  assertEquals(c.instances, ["worker-sylo"]);
  assertEquals(r.connected, true);
  assertEquals(r.name, "sylo-worker");
  assertEquals(r.tokenName, "sylo-mac");
  assertEquals(r.domain, `gui/${UID}`);
  assertEquals(r.user, "runner");
  assertEquals(r.concurrency, "4");
  assertEquals(r.swampVersion, SWAMP_VERSION);
  assertEquals(r.service.name, label("sylo"));
  assertEquals(r.changed, true);
  assert(!JSON.stringify(r).includes("s3cr3t"));
  fixedPath(mac);
});

Deno.test("host connectWorker re-run with the same inputs changes nothing", async () => {
  const mac = fakeMac();
  const c = wctx();
  await wrun("connectWorker", connect(), mac, c);
  await wrun("connectWorker", connect(), mac, c);
  assertEquals(mac.starts.get(label("sylo")), 1);
  assertEquals(c.last().changed, false);
  assert(
    !mac.files.get(`${LA}/${label("sylo")}.plist`)!.includes("--concurrency"),
  );
  assertEquals(c.last().path, GUEST_PATH);
});

Deno.test("host connectWorker: a new token restarts only this id", async () => {
  const mac = fakeMac();
  const c = wctx();
  await wrun("connectWorker", connect({ id: "other" }), mac, c);
  await wrun("connectWorker", connect(), mac, c);
  await wrun("connectWorker", connect({ token: WTOKEN2 }), mac, c);
  assertEquals(mac.starts.get(label("sylo")), 2);
  assertEquals(mac.starts.get(label("other")), 1);
  assertEquals(mac.files.get(`${wdir("sylo")}/token`), WTOKEN2);
  assertEquals(mac.files.get(`${wdir("other")}/token`), WTOKEN);
  assertEquals(c.last().changed, true);
  // A label, concurrency or path change restarts it too.
  await wrun(
    "connectWorker",
    connect({ token: WTOKEN2, labels: { ci: "1" } }),
    mac,
    c,
  );
  await wrun(
    "connectWorker",
    connect({ token: WTOKEN2, labels: { ci: "1" }, concurrency: "auto" }),
    mac,
    c,
  );
  await wrun(
    "connectWorker",
    connect({
      token: WTOKEN2,
      labels: { ci: "1" },
      concurrency: "auto",
      path: "/opt/bin:/usr/bin",
    }),
    mac,
    c,
  );
  assertEquals(mac.starts.get(label("sylo")), 5);
  assertEquals(mac.starts.get(label("other")), 1);
});

Deno.test("host connectWorker with and without a server token", async () => {
  const mac = fakeMac();
  const c = wctx();
  await wrun("connectWorker", connect({ serverToken: WSERVER }), mac, c);
  const d = wdir("sylo");
  assertEquals(mac.files.get(`${d}/server-token`), WSERVER);
  assertEquals(mac.modes.get(`${d}/server-token`), 0o600);
  const plist = () => mac.files.get(`${LA}/${label("sylo")}.plist`)!;
  assert(plist().includes(`<string>${d}/server-token</string>`));
  await wrun("connectWorker", connect(), mac, c);
  assert(!plist().includes("--server-token-file"));
  assertEquals(mac.starts.get(label("sylo")), 2);
});

Deno.test("host connectWorker honours launchdDomain user/<uid> and moves between domains", async () => {
  const mac = fakeMac();
  const c = wctx({ launchdDomain: `user/${UID}` });
  await wrun("connectWorker", connect(), mac, c);
  const inDir = `${wdir("sylo")}/${label("sylo")}.plist`;
  const inLa = `${LA}/${label("sylo")}.plist`;
  assert(mac.files.has(inDir));
  assert(!mac.files.has(inLa), "a GUI login would load a second copy");
  assert(mac.agents.has(`user/${UID}/${label("sylo")}`));
  assertEquals(c.last().domain, `user/${UID}`);
  // auto, with a GUI session: one copy, in gui/, from LaunchAgents.
  await wrun("connectWorker", connect(), mac, wctx());
  assert(mac.files.has(inLa));
  assert(!mac.files.has(inDir));
  assert(mac.agents.has(`gui/${UID}/${label("sylo")}`));
  assert(!mac.agents.has(`user/${UID}/${label("sylo")}`));
  // A job loaded in both domains is not "running": it is restarted in one.
  mac.agents.set(`user/${UID}/${label("sylo")}`, { plist: inDir });
  const before = mac.starts.get(label("sylo"))!;
  await wrun("connectWorker", connect(), mac, wctx());
  assertEquals(mac.starts.get(label("sylo")), before + 1);
  assertEquals(
    [...mac.agents.keys()].filter((k) => k.endsWith(label("sylo"))),
    [`gui/${UID}/${label("sylo")}`],
  );
});

Deno.test("host connectWorker with no GUI session runs in user/", async () => {
  const mac = fakeMac({ noGui: true });
  const c = wctx();
  await wrun("connectWorker", connect(), mac, c);
  assertEquals(c.last().domain, `user/${UID}`);
  assert(mac.files.has(`${wdir("sylo")}/${label("sylo")}.plist`));
});

Deno.test("host connectWorker refuses a directory it did not make", async () => {
  const mac = fakeMac();
  // The Mac's own worker, installed by hand.
  mac.dirs.add(wdir("global"));
  mac.files.set(`${wdir("global")}/token`, "global.hand-made");
  const c = wctx();
  const e = await assertRejects(
    () => wrun("connectWorker", connect({ id: "global" }), mac, c),
    Error,
    "was not made by this extension",
  );
  assert(e.message.includes(wdir("global")));
  assertEquals(mac.files.get(`${wdir("global")}/token`), "global.hand-made");
  assert(!mac.files.has(`${wdir("global")}/.tart-host-worker`));
  assertEquals(c.records.length, 0);
  assertEquals(mac.starts.size, 0);
  // disconnect leaves it alone too.
  await assertRejects(
    () => wrun("disconnectWorker", { id: "global", confirm: true }, mac, c),
    Error,
    "was not made by this extension",
  );
  assertEquals(mac.files.get(`${wdir("global")}/token`), "global.hand-made");
});

Deno.test("host connectWorker takes over its own label's leftovers", async () => {
  const mac = fakeMac();
  // A plist and job of this extension's label whose directory is gone.
  const inLa = `${LA}/${label("sylo")}.plist`;
  mac.files.set(inLa, "<plist/>");
  mac.agents.set(`user/${UID}/${label("sylo")}`, { plist: inLa });
  // A claim cut off part way, and a removal cut off part way.
  mac.dirs.add(`${wdir("sylo")}.tmp.123`);
  mac.files.set(`${wdir("sylo")}.tmp.123/.tart-host-worker`, "x");
  mac.dirs.add(`${wdir("sylo")}.rm.456`);
  mac.files.set(`${wdir("sylo")}.rm.456/.tart-host-worker`, "x");
  const c = wctx();
  await wrun("connectWorker", connect(), mac, c);
  assert(!mac.dirs.has(`${wdir("sylo")}.tmp.123`));
  assert(!mac.dirs.has(`${wdir("sylo")}.rm.456`));
  assertEquals(
    [...mac.agents.keys()].filter((k) => k.endsWith(label("sylo"))),
    [`gui/${UID}/${label("sylo")}`],
  );
});

Deno.test("host connectWorker refuses reserved, empty and invalid ids", () => {
  const args = model.methods.connectWorker.arguments;
  for (
    const id of [
      "",
      "token",
      "server-token",
      "cache",
      "Sylo",
      "-x",
      "a/b",
      "a".repeat(32),
    ]
  ) {
    assert(!args.safeParse(connect({ id })).success, id);
  }
  assert(
    !model.methods.disconnectWorker.arguments.safeParse({
      id: "",
      confirm: true,
    }).success,
  );
  for (const concurrency of ["0", "-1", "two", "1.5"]) {
    assert(!args.safeParse(connect({ concurrency })).success, concurrency);
  }
  assert(args.safeParse(connect({ concurrency: null, path: null })).success);
  assert(!args.safeParse(connect({ path: "relative:/usr/bin" })).success);
});

Deno.test("host connectWorker refuses a missing swamp, and records an unreadable version as null", async () => {
  const none = fakeMac({ swampVersion: null });
  await assertRejects(
    () => wrun("connectWorker", connect(), none, wctx()),
    Error,
    `swamp is not at ${SWAMP_BIN}`,
  );
  assertEquals(none.starts.size, 0);
  const dev = fakeMac({ swampVersion: "swamp dev-build" });
  const c = wctx();
  await wrun("connectWorker", connect(), dev, c);
  assertEquals(c.last().swampVersion, null);
  assertEquals(c.warnings, []);
  // There, but its --version fails: connected, of unknown release.
  const broken = fakeMac({ swampVersion: "fails" });
  const b = wctx();
  await wrun("connectWorker", connect(), broken, b);
  assertEquals(b.last().connected, true);
  assertEquals(b.last().swampVersion, null);
  assertEquals(b.last().swampPath, SWAMP_BIN);
  assert(
    b.warnings.some((w) =>
      w.includes(`${SWAMP_BIN} --version failed`) &&
      w.includes("Library not loaded")
    ),
    b.warnings.join("\n"),
  );
});

Deno.test("host connectWorker stops before writing when a stale plist cannot be removed", async () => {
  // Last run in user/; now auto takes gui/, and the old plist will not go.
  const inDir = `${wdir("sylo")}/${label("sylo")}.plist`;
  const inLa = `${LA}/${label("sylo")}.plist`;
  const mac = fakeMac({ rmFails: [inDir] });
  await wrun(
    "connectWorker",
    connect(),
    mac,
    wctx({ launchdDomain: `user/${UID}` }),
  );
  assert(mac.files.has(inDir));
  const before = mac.starts.get(label("sylo"));
  const c = wctx();
  const e = await assertRejects(
    () => wrun("connectWorker", connect({ token: WTOKEN2 }), mac, c),
    Error,
    `removing ${inDir}`,
  );
  assert(e.message.includes("on the Mac"), e.message);
  assert(!mac.files.has(inLa), "a login would load the new token");
  // Nothing was written: the old plist still names the old token.
  assertEquals(mac.files.get(`${wdir("sylo")}/token`), WTOKEN);
  assertEquals(mac.starts.get(label("sylo")), before);
  assertEquals(c.records.length, 0);
});

Deno.test("host connectWorker stops a worker that does not enroll, naming why", async () => {
  let log = "Worker stopped: enrollment token revoked";
  const mac = fakeMac({ hostWorkerLog: () => log });
  const e = await assertRejects(
    () => wrun("connectWorker", connect(), mac, wctx()),
    Error,
    "the swamp worker on the Mac stopped: enrollment token revoked",
  );
  assert(!e.message.includes("guest"));
  assert(e.message.includes(SWAMP_VERSION));
  assert(
    e.message.includes(
      "LaunchAgent was removed, so it does not start again at login; run connectWorker again",
    ),
    e.message,
  );
  // Stopped in both domains, and no plist left for a login to load.
  assert(![...mac.agents.keys()].some((k) => k.endsWith(label("sylo"))));
  assert(!mac.files.has(`${LA}/${label("sylo")}.plist`));
  assert(!mac.files.has(`${wdir("sylo")}/${label("sylo")}.plist`));
  // The directory stays; on the same Mac, a good token enrolls it again.
  assert(mac.files.has(`${wdir("sylo")}/.tart-host-worker`));
  log = 'Enrolled as "sylo-worker"';
  const c = wctx();
  await wrun("connectWorker", connect({ token: WTOKEN2 }), mac, c);
  assertEquals(c.last().connected, true);
  assertEquals(c.last().name, "sylo-worker");
  assert(mac.files.has(`${LA}/${label("sylo")}.plist`));
  assert(mac.agents.has(`gui/${UID}/${label("sylo")}`));
  assertEquals(mac.starts.get(label("sylo")), 2);
});

Deno.test("host connectWorker removes a restarted worker that then cannot enroll, saying so", async () => {
  let log = 'Enrolled as "sylo-worker"';
  const mac = fakeMac({ hostWorkerLog: () => log });
  await wrun("connectWorker", connect(), mac, wctx());
  // A label change restarts it while the serve cannot be reached.
  log = "Connecting...";
  const e = await assertRejects(
    () =>
      wrun(
        "connectWorker",
        connect({ labels: { ci: "1" }, enrollTimeoutSeconds: 5 }),
        mac,
        wctx(),
      ),
    Error,
    "did not enroll",
  );
  assert(e.message.includes("run connectWorker again"), e.message);
  assert(!mac.files.has(`${LA}/${label("sylo")}.plist`));
  assert(![...mac.agents.keys()].some((k) => k.endsWith(label("sylo"))));
});

Deno.test("host connectWorker keeps the LaunchAgent of a worker it did not restart", async () => {
  const mac = fakeMac();
  await wrun("connectWorker", connect(), mac, wctx());
  // Running and unchanged, its enrollment long scrolled out of the log.
  mac.files.set(`${wdir("sylo")}/worker.log`, "Polling...\n".repeat(500));
  const e = await assertRejects(
    () =>
      wrun("connectWorker", connect({ enrollTimeoutSeconds: 5 }), mac, wctx()),
    Error,
    "did not enroll",
  );
  assert(!e.message.includes("LaunchAgent was removed"), e.message);
  assertEquals(mac.starts.get(label("sylo")), 1);
  assert(mac.files.has(`${LA}/${label("sylo")}.plist`));
});

Deno.test("host connectWorker refuses another Mac", async () => {
  await assertRejects(
    () => wrun("connectWorker", connect(), fakeMac({ os: "linux" }), wctx()),
    Error,
    "Apple silicon Mac",
  );
});

Deno.test("host disconnectWorker needs confirm, and removes only its id", async () => {
  const mac = fakeMac();
  mac.dirs.add(wdir("global"));
  mac.files.set(`${wdir("global")}/token`, "global.hand-made");
  const c = wctx();
  await wrun("connectWorker", connect({ id: "other" }), mac, c);
  await wrun("connectWorker", connect(), mac, c);
  await assertRejects(
    () => wrun("disconnectWorker", { id: "sylo" }, mac, c),
    Error,
    "confirm: true",
  );
  assert(mac.agents.has(`gui/${UID}/${label("sylo")}`));
  // Connected in gui/, disconnected while auto says user/: both plists go.
  mac.files.set(`${wdir("sylo")}/${label("sylo")}.plist`, "<plist/>");
  const d = wctx({ launchdDomain: `user/${UID}` });
  await wrun("disconnectWorker", { id: "sylo", confirm: true }, mac, d);
  assert(!mac.files.has(`${LA}/${label("sylo")}.plist`));
  assert(![...mac.files.keys()].some((p) => p.startsWith(wdir("sylo"))));
  assert(!mac.dirs.has(wdir("sylo")));
  assert(![...mac.agents.keys()].some((k) => k.endsWith(label("sylo"))));
  assertEquals(d.last().connected, false);
  assertEquals(d.last().changed, true);
  assert(d.info.some((m) => m.includes("revoke it on the project's serve")));
  // The other id and the Mac's own worker are untouched.
  assert(mac.agents.has(`gui/${UID}/${label("other")}`));
  assertEquals(mac.files.get(`${wdir("other")}/token`), WTOKEN);
  assertEquals(mac.files.get(`${wdir("global")}/token`), "global.hand-made");
  // Again: nothing to do.
  await wrun("disconnectWorker", { id: "sylo", confirm: true }, mac, d);
  assertEquals(d.last().changed, false);
});

Deno.test("the host label is outside every VM job label", () => {
  assert(label("ci").startsWith("dev.ehazlett.tart._host-worker."));
  assert(!VmName.safeParse("_host-worker.ci").success);
});

// The ownership scripts, run by a real /bin/sh against a temporary home.
Deno.test("host worker directory scripts work in a real shell", async () => {
  const home = await Deno.makeTempDir();
  try {
    const real = fakeMac();
    const live: typeof real.host = {
      ...real.host,
      run: (cmd, args, t, o) => runCommand(cmd, args, t, commandLocale(), o),
    };
    const sh = hostShell(live);
    const dir = `${home}/.swamp-worker/sylo`;
    assertEquals(await probeHostDir(sh, dir), "absent");
    // A claim cut off part way is cleared.
    await Deno.mkdir(`${dir}.tmp.1`, { recursive: true });
    await Deno.writeTextFile(`${dir}.tmp.1/.tart-host-worker`, "x");
    assertEquals(await claimHostDir(sh, dir, "sylo"), true);
    assertEquals(await claimHostDir(sh, dir, "sylo"), false);
    assertEquals(await probeHostDir(sh, dir), "ours");
    assertEquals((await Deno.stat(dir)).mode! & 0o777, 0o700);
    assertEquals(
      (await Deno.stat(`${dir}/.tart-host-worker`)).mode! & 0o777,
      0o600,
    );
    assertEquals(
      await Deno.readTextFile(`${dir}/.tart-host-worker`),
      "@ehazlett/tart host worker sylo\n",
    );
    await assertRejects(() => Deno.stat(`${dir}.tmp.1`));
    await Deno.writeTextFile(`${dir}/token`, "x");
    assertEquals(await removeHostDir(sh, dir), true);
    assertEquals(await probeHostDir(sh, dir), "absent");
    assertEquals(await removeHostDir(sh, dir), false);
    // A directory without the mark is refused, and kept.
    const other = `${home}/.swamp-worker/global`;
    await Deno.mkdir(other, { recursive: true });
    await Deno.writeTextFile(`${other}/token`, "keep");
    assertEquals(await probeHostDir(sh, other), "unmarked");
    await assertRejects(
      () => claimHostDir(sh, other, "global"),
      Error,
      "left alone",
    );
    await assertRejects(() => removeHostDir(sh, other), Error, "left alone");
    assertEquals(await Deno.readTextFile(`${other}/token`), "keep");

    // Stale plists: removed, then gone; one rm cannot remove stops it.
    const plist = `${home}/Library/LaunchAgents/x.plist`;
    await Deno.mkdir(`${home}/Library/LaunchAgents`, { recursive: true });
    await Deno.writeTextFile(plist, "<plist/>");
    const absent = `${home}/none.plist`;
    assertEquals(await removeStalePlists(sh, [absent, plist]), true);
    await assertRejects(() => Deno.stat(plist));
    assertEquals(await removeStalePlists(sh, [absent, plist]), false);
    const stuck = `${home}/stuck.plist`;
    await Deno.mkdir(stuck);
    await Deno.writeTextFile(`${stuck}/x`, "x");
    await Deno.writeTextFile(plist, "<plist/>");
    await assertRejects(
      () => removeStalePlists(sh, [stuck, plist]),
      Error,
      `removing ${stuck}`,
    );
    assert((await Deno.stat(plist)).isFile, "stops at the first failure");

    // A swamp: present, missing, a directory, or a --version that fails.
    const bin = (name: string, body: string) => {
      const f = `${home}/${name}`;
      Deno.writeTextFileSync(f, `#!/bin/sh\n${body}\n`);
      Deno.chmodSync(f, 0o755);
      return f;
    };
    const good = bin("swamp", `echo "swamp ${SWAMP_VERSION}"`);
    // The good one first, so a home that cannot run scripts fails here.
    assertEquals(await probeSwamp(sh, good), {
      version: SWAMP_VERSION,
      failed: null,
    });
    // Only standard output names the release, not a notice on stderr.
    assertEquals(
      await probeSwamp(
        sh,
        bin(
          "noisy",
          `echo "notice: swamp 20990101.000000.0-sha.deadbeef is out" >&2; echo "swamp ${SWAMP_VERSION}"`,
        ),
      ),
      { version: SWAMP_VERSION, failed: null },
    );
    assertEquals(await probeSwamp(sh, `${home}/nothing`), "missing");
    assertEquals(await probeSwamp(sh, `${home}/Library`), "missing");
    const notExec = `${home}/plain`;
    await Deno.writeTextFile(notExec, "x");
    assertEquals(await probeSwamp(sh, notExec), "missing");
    assertEquals(
      await probeSwamp(sh, bin("broken", "echo 'dyld: nope' >&2; exit 1")),
      { version: null, failed: "dyld: nope" },
    );
    assertEquals(
      await probeSwamp(sh, bin("three", "echo three; exit 3")),
      { version: null, failed: "three" },
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
