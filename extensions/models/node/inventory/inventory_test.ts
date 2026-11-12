import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { InventoryHost } from "./collect.ts";
import { INVENTORY_SCHEMA, InventorySchema, model } from "./inventory.ts";

const FILES: Record<string, string> = {
  "/etc/os-release":
    'ID=debian\nVERSION_ID="13"\nDEBIAN_VERSION_FULL=13.2\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n',
  "/proc/stat": "btime 1762851600\n",
  "/proc/cpuinfo": "model name\t: AMD EPYC 7763\n",
  "/sys/devices/system/cpu/online": "0-7\n",
};

function host(overrides: Partial<InventoryHost> = {}): InventoryHost {
  return {
    os: "linux",
    arch: "x86_64",
    hostname: () => "web-01",
    memoryTotal: () => 16 * 1024 ** 3,
    osRelease: () => "6.12.48+deb13-amd64",
    readTextFile: (path) =>
      path in FILES
        ? Promise.resolve(FILES[path])
        : Promise.reject(new Error(`no ${path}`)),
    run: () => Promise.reject(new Deno.errors.NotFound("no commands")),
    now: () => new Date("2026-11-12T03:00:00Z"),
    ...overrides,
  };
}

/** A test context whose readResource returns what the last sync wrote. */
function ctx() {
  const t = createModelTestContext({
    globalArgs: model.globalArguments.parse({}),
    methodName: "sync",
  });
  const asked: string[] = [];
  const context = {
    ...t.context,
    readResource: (name: string) => {
      asked.push(name);
      const w = t.getWrittenResources().filter((r) => r.name === name);
      return Promise.resolve(
        w.length ? w[w.length - 1].data as Record<string, unknown> : null,
      );
    },
  };
  return { ...t, context, asked };
}

Deno.test("sync writes one host record named after the host", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx();
  const r = await model.methods.sync.execute({ _host: host() }, context);
  const w = getWrittenResources();
  assertEquals(w.length, 1);
  assertEquals([w[0].specName, w[0].name], ["host", "web-01"]);
  const data = InventorySchema.parse(w[0].data);
  assertEquals(data.schema, INVENTORY_SCHEMA);
  assertEquals(
    [data.distroVersionFull, data.cpuModel, data.cpuCount, data.memoryBytes],
    ["13.2", "AMD EPYC 7763", 8, 16 * 1024 ** 3],
  );
  assertEquals(data.changedAt, data.collectedAt);
  assertEquals(r.dataHandles.length, 1);
  assertEquals(getLogsByLevel("warning"), []);
});

Deno.test("a second sync of an unchanged node keeps changedAt", async () => {
  const { context, getWrittenResources, asked } = ctx();
  await model.methods.sync.execute({ _host: host() }, context);
  await model.methods.sync.execute(
    { _host: host({ now: () => new Date("2026-11-12T04:00:00Z") }) },
    context,
  );
  const [a, b] = getWrittenResources().map((w) =>
    InventorySchema.parse(w.data)
  );
  assertEquals(asked, ["web-01", "web-01"]);
  assertEquals(b.collectedAt, "2026-11-12T04:00:00.000Z");
  assertEquals(b.changedAt, a.changedAt);
});

Deno.test("sync works without readResource", async () => {
  const t = createModelTestContext({
    globalArgs: model.globalArguments.parse({}),
    methodName: "sync",
  });
  const { readResource: _, ...context } = t.context;
  await model.methods.sync.execute({ _host: host() }, context);
  assertEquals(t.getWrittenResources().length, 1);
});

Deno.test("sync warns about each fact it could not read", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx();
  await model.methods.sync.execute(
    {
      _host: host({ readTextFile: () => Promise.reject(new Error("denied")) }),
    },
    context,
  );
  assertEquals(getWrittenResources().length, 1);
  assertEquals(getLogsByLevel("warning").length, 4);
});

Deno.test("sync sanitizes the instance name and warns", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx();
  await model.methods.sync.execute(
    { _host: host({ hostname: () => "web 01.example.com." }) },
    context,
  );
  const w = getWrittenResources()[0];
  assertEquals(w.name, "web-01.example.com");
  assertEquals(
    (w.data as { hostname: string }).hostname,
    "web 01.example.com.",
  );
  assertEquals(getLogsByLevel("warning").length, 1);
});

Deno.test("sync fails on an unsupported OS without writing", async () => {
  const { context, getWrittenResources } = ctx();
  await assertRejects(
    () =>
      model.methods.sync.execute({ _host: host({ os: "freebsd" }) }, context),
    Error,
    "unsupported operating system freebsd",
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("commandTimeoutMs is bounded", () => {
  assertEquals(
    model.globalArguments.safeParse({ commandTimeoutMs: 10 }).success,
    false,
  );
  assertEquals(model.globalArguments.parse({}).commandTimeoutMs, 10_000);
});
