import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { fakeMac, type FakeOptions, MACOS } from "./_lib/fake_testing.ts";
import { type GlobalArgs, type HostRecord, HostSchema, model } from "./host.ts";
import { model as vmModel } from "./vm.ts";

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
  assert(!mac.jobs.has("com.ehazlett.tart._probe"));
});

for (const how of ["fails", "hangs"] as const) {
  Deno.test(`sync says how to allow launchd onto a volume when tart ${how}`, async () => {
    const mac = mac4tb({ volumeDenied: how });
    const c = ctx({ tartHome: HOME4TB });
    await run("sync", {}, mac, c);
    assertEquals(c.last().tartHome.volumeAccess, "denied");
    assert(c.last().problems.some((p) => p.includes("Full Disk Access")));
    assert(!mac.jobs.has("com.ehazlett.tart._probe"));
  });
}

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
