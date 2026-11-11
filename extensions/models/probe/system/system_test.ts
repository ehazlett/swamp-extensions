import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import { SampleSchema } from "../../_lib/sample.ts";
import type { CommandResult, Host } from "./collect.ts";
import { instanceName, model } from "./system.ts";

const DF_K = `Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda1        102400000 51200000  46080000      53% /
`;

function host(overrides: Partial<Host> = {}): Host {
  let reads = 0;
  return {
    os: "linux",
    hostname: () => "web-01",
    cpuCount: () => 4,
    loadavg: () => [0, 0, 0],
    memoryInfo: () => ({
      total: 1024,
      available: 512,
      swapTotal: 0,
      swapFree: 0,
    }),
    readTextFile: () =>
      Promise.resolve(
        reads++ === 0 ? "cpu  1 0 1 8 0 0 0 0\n" : "cpu  2 0 2 16 0 0 0 0\n",
      ),
    run: (_cmd: string, args: string[]): Promise<CommandResult> =>
      Promise.resolve(
        args[0] === "-Pk"
          ? { code: 0, stdout: DF_K, stderr: "" }
          : { code: 1, stdout: "", stderr: "unsupported" },
      ),
    sleep: () => Promise.resolve(),
    realPath: (path: string) => Promise.resolve(path),
    ...overrides,
  };
}

const globalArgs = model.globalArguments.parse({});

function ctx() {
  return createModelTestContext({ globalArgs, methodName: "sample" });
}

Deno.test("global arguments default to measuring /", () => {
  assertEquals(globalArgs.filesystems, [{ path: "/" }]);
  assertEquals(globalArgs.cpuWindowMs, 1000);
  assertEquals(globalArgs.commandTimeoutMs, 10_000);
});

Deno.test("global arguments reject a relative filesystem path", () => {
  const r = model.globalArguments.safeParse({
    filesystems: [{ path: "tank" }],
  });
  assertEquals(r.success, false);
});

Deno.test("global arguments have no fleet-wide target override", () => {
  // A target shared by every worker would merge the fleet into one instance.
  assertEquals("target" in model.globalArguments.shape, false);
});

Deno.test("instanceName replaces unsafe characters and drops a trailing dot", () => {
  assertEquals(instanceName("web-01"), "web-01");
  assertEquals(instanceName("web 01.example"), "web-01.example");
  assertEquals(instanceName("db.example.com."), "db.example.com");
});

Deno.test("sample writes one schema-valid sample named after the host", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx();
  const result = await model.methods.sample.execute({ _host: host() }, context);

  const written = getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "sample");
  assertEquals(written[0].name, "web-01");
  SampleSchema.parse(written[0].data);
  assertEquals(result.dataHandles.length, 1);
  assertEquals(getLogsByLevel("warning").length, 0);
  assertEquals(getLogsByLevel("info").length, 2); // entry and completion
});

Deno.test("sample warns when the host name had to be changed", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx();
  await model.methods.sample.execute(
    { _host: host({ hostname: () => "web 01.example" }) },
    context,
  );
  assertEquals(getWrittenResources()[0].name, "web-01.example");
  // The sample keeps the real host name; only the instance name changes.
  assertEquals(
    SampleSchema.parse(getWrittenResources()[0].data).target,
    "web 01.example",
  );
  assertEquals(getLogsByLevel("warning").length, 1);
});

Deno.test("sample's filesystems input overrides the configured paths", async () => {
  const seen: string[] = [];
  const h = host({
    run: (_cmd, args) => {
      seen.push(args.at(-1)!);
      return Promise.resolve({ code: 0, stdout: DF_K, stderr: "" });
    },
  });
  const { context } = ctx();
  await model.methods.sample.execute(
    { filesystems: [{ path: "/var" }], _host: h },
    context,
  );
  assertEquals([...new Set(seen)], ["/var"]);
});

Deno.test("sample logs each partial-collection error as a warning", async () => {
  const { context, getLogsByLevel } = ctx();
  await model.methods.sample.execute(
    {
      _host: host({
        readTextFile: () => Promise.reject(new Error("permission denied")),
      }),
    },
    context,
  );
  const warnings = getLogsByLevel("warning");
  assertEquals(warnings.length, 1);
});

Deno.test("sample writes nothing when collection fails outright", async () => {
  const { context, getWrittenResources } = ctx();
  await assertRejects(() =>
    model.methods.sample.execute({ _host: host({ os: "windows" }) }, context)
  );
  assertEquals(getWrittenResources().length, 0);
});
