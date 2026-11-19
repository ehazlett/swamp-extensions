import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { fakeMac, type FakeOptions, HOME, MACOS } from "./_lib/fake_testing.ts";
import {
  type GlobalArgs,
  logPath,
  model,
  plistPath,
  runArgs,
  VM_SCHEMA,
  type VmRecord,
  VmSchema,
} from "./vm.ts";

const IMAGE = "ghcr.io/cirruslabs/macos-sequoia-base:latest";
const LABEL = "com.ehazlett.tart.dev";

/** A context for the behavior `dev` that keeps what it writes. */
function ctx(args: Record<string, unknown> = {}, name = "dev") {
  const written: VmRecord[] = [];
  const warnings: string[] = [];
  return {
    written,
    warnings,
    last: () => written.at(-1)!,
    context: {
      globalArgs: model.globalArguments.parse({
        image: IMAGE,
        ...args,
      }) as GlobalArgs,
      definition: { name },
      logger: { info() {}, warning: (m: string) => void warnings.push(m) },
      writeResource: (
        _spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        written.push(VmSchema.parse(data));
        return Promise.resolve({ name: inst });
      },
    },
  };
}

type Method = keyof typeof model.methods;

function exec(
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

/** A Mac with VM `dev` already created. */
async function created(
  opts: FakeOptions = {},
  args: Record<string, unknown> = {},
) {
  const mac = fakeMac(opts);
  const c = ctx(args);
  await exec("create", {}, mac, c);
  return { mac, c };
}

Deno.test("create clones the image, applies settings, and does not start", async () => {
  const mac = fakeMac();
  const c = ctx({ cpu: 6, memoryMb: 16384, diskGb: 80 });
  await exec("create", {}, mac, c);
  assertEquals(mac.vms.get("dev"), {
    ...MACOS,
    cpu: 6,
    memoryMb: 16384,
    diskGb: 80,
  });
  assert(mac.calls.includes(`/opt/homebrew/bin/tart clone ${IMAGE} dev`));
  assert(
    mac.calls.includes(
      "/opt/homebrew/bin/tart set dev --cpu 6 --memory 16384 --disk-size 80",
    ),
  );
  const r = c.last();
  assertEquals(r.schema, VM_SCHEMA);
  assertEquals(
    [r.state, r.os, r.cpu, r.memoryMb, r.diskGb, r.changed, r.action],
    ["stopped", "darwin", 6, 16384, 80, true, "create"],
  );
  assertEquals(r.supervisor, {
    label: LABEL,
    domain: "gui/501",
    plist: null,
    loaded: false,
    state: null,
    pid: null,
    lastExit: null,
  });
  assertEquals(r.tartVersion, "2.22.4");
  assertEquals(mac.jobs.size, 0);
});

Deno.test("create on an existing VM changes nothing and warns about drift", async () => {
  const { mac } = await created();
  const c = ctx({ cpu: 8 });
  const before = mac.calls.length;
  await exec("create", {}, mac, c);
  assertEquals(c.last().changed, false);
  assertEquals(mac.vms.get("dev")!.cpu, 4);
  assert(!mac.calls.slice(before).some((x) => / (clone|set) /.test(x)));
  assertEquals(c.warnings.length, 1);
});

Deno.test("start runs tart run under a launchd job and waits for running", async () => {
  const { mac } = await created();
  const c = ctx();
  await exec("start", {}, mac, c);
  const r = c.last();
  assertEquals([r.state, r.changed], ["running", true]);
  assertEquals(r.supervisor.loaded, true);
  assertEquals(r.supervisor.state, "running");
  assertEquals(r.supervisor.plist, plistPath(HOME, "dev", false));
  const plist = mac.files.get(plistPath(HOME, "dev", false))!;
  assertStringIncludes(
    plist,
    "<string>/opt/homebrew/bin/tart</string>\n\t\t<string>run</string>",
  );
  assertStringIncludes(plist, "<string>--no-graphics</string>");
  assertStringIncludes(plist, `<string>${logPath(HOME, "dev")}</string>`);
  assert(
    mac.calls.includes(
      `/bin/launchctl bootstrap gui/501 ${plistPath(HOME, "dev", false)}`,
    ),
  );
});

Deno.test("start on a running VM does nothing", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx();
  const before = mac.calls.length;
  await exec("start", {}, mac, c);
  assertEquals(c.last().changed, false);
  assert(!mac.calls.slice(before).some((x) => x.includes("bootstrap")));
});

Deno.test("start falls back to the user domain with no GUI session", async () => {
  const { mac } = await created({ noGui: true });
  const c = ctx();
  await exec("start", {}, mac, c);
  assertEquals(c.last().supervisor.domain, "user/501");
});

Deno.test("a launchd domain of another user is refused", async () => {
  const mac = fakeMac();
  await assertRejects(
    () => exec("sync", {}, mac, ctx({ launchdDomain: "gui/502" })),
    Error,
    "belongs to another user",
  );
});

Deno.test("start that fails reports tart run's output and unloads the job", async () => {
  const { mac } = await created({ runFails: "Error: VM requires macOS 15" });
  const err = await assertRejects(
    () => exec("start", {}, mac, ctx()),
    Error,
    "did not start",
  );
  assertStringIncludes(err.message, "Error: VM requires macOS 15");
  assertStringIncludes(err.message, "last exited 1");
  assertEquals(mac.jobs.size, 0);
});

Deno.test("start that hangs on an external volume says how to allow it", async () => {
  const opts = { runHangs: true };
  const mac = fakeMac(opts);
  mac.dirs.add("/Volumes/4TB/tart");
  const args = { tartHome: "/Volumes/4TB/tart", startTimeoutMs: 5000 };
  await exec("create", {}, mac, ctx(args));
  const err = await assertRejects(
    () => exec("start", {}, mac, ctx(args)),
    Error,
    "within 5000ms (tart run was still running)",
  );
  assertStringIncludes(err.message, "Full Disk Access");
  assertEquals(mac.jobs.size, 0);
});

Deno.test("autostart puts the job in LaunchAgents and keeps it after stop", async () => {
  const { mac } = await created({}, { autostart: true });
  await exec("start", {}, mac, ctx({ autostart: true }));
  const agent = plistPath(HOME, "dev", true);
  assertEquals(agent, `${HOME}/Library/LaunchAgents/${LABEL}.plist`);
  assert(mac.files.has(agent));
  await exec("stop", { confirm: true }, mac, ctx({ autostart: true }));
  assert(mac.files.has(agent));
  assertEquals(mac.jobs.size, 0);
});

Deno.test("turning autostart off moves the job out of LaunchAgents", async () => {
  const { mac } = await created({}, { autostart: true });
  await exec("start", {}, mac, ctx({ autostart: true }));
  await exec("stop", { confirm: true }, mac, ctx({ autostart: true }));
  await exec("start", {}, mac, ctx());
  assert(!mac.files.has(plistPath(HOME, "dev", true)));
  assert(mac.files.has(plistPath(HOME, "dev", false)));
});

for (const m of ["stop", "restart", "suspend", "delete"] as const) {
  Deno.test(`${m} refuses without confirm`, async () => {
    const { mac } = await created();
    await assertRejects(() => exec(m, {}, mac, ctx()), Error, "confirm: true");
  });
}

Deno.test("stop shuts the guest down and unloads its job", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx({ stopTimeoutSeconds: 30 }));
  const c = ctx({ stopTimeoutSeconds: 30 });
  await exec("stop", { confirm: true }, mac, c);
  assert(mac.calls.includes("/opt/homebrew/bin/tart stop dev --timeout 30"));
  assertEquals([c.last().state, c.last().changed, c.last().supervisor.loaded], [
    "stopped",
    true,
    false,
  ]);
  assert(!mac.files.has(plistPath(HOME, "dev", false)));
});

Deno.test("stop on a stopped VM does nothing", async () => {
  const { mac } = await created();
  const c = ctx();
  await exec("stop", { confirm: true }, mac, c);
  assertEquals(c.last().changed, false);
  assert(!mac.calls.some((x) => x.includes("tart stop")));
});

Deno.test("restart stops then starts a running VM", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const pid = mac.jobs.get(LABEL)!.pid;
  const c = ctx();
  await exec("restart", { confirm: true }, mac, c);
  assertEquals(c.last().state, "running");
  assert(mac.jobs.get(LABEL)!.pid !== pid);
});

Deno.test("restart applies changed run flags", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  await exec("restart", { confirm: true }, mac, ctx({ suspendable: true }));
  assertStringIncludes(
    mac.files.get(plistPath(HOME, "dev", false))!,
    "<string>--suspendable</string>",
  );
});

Deno.test("suspend needs suspendable, then saves and resumes on start", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  await assertRejects(
    () => exec("suspend", { confirm: true }, mac, ctx()),
    Error,
    "suspendable: true",
  );
  await exec("restart", { confirm: true }, mac, ctx({ suspendable: true }));
  const c = ctx({ suspendable: true });
  await exec("suspend", { confirm: true }, mac, c);
  assertEquals([c.last().state, c.last().supervisor.loaded], [
    "suspended",
    false,
  ]);
  const again = ctx({ suspendable: true });
  await exec("suspend", { confirm: true }, mac, again);
  assertEquals(again.last().changed, false);
  await exec("start", {}, mac, again);
  assertEquals(again.last().state, "running");
});

Deno.test("delete stops a running VM, removes its job, and deletes it", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await exec("delete", { confirm: true }, mac, c);
  assertEquals(mac.vms.size, 0);
  assertEquals(mac.jobs.size, 0);
  assertEquals([c.last().state, c.last().changed, c.last().supervisor.plist], [
    "absent",
    true,
    null,
  ]);
  const again = ctx();
  await exec("delete", { confirm: true }, mac, again);
  assertEquals(again.last().changed, false);
});

Deno.test("methods on a VM never created say to run create", async () => {
  const mac = fakeMac();
  await assertRejects(
    () => exec("start", {}, mac, ctx()),
    Error,
    "run create first",
  );
  const c = ctx();
  await exec("sync", {}, mac, c);
  assertEquals(c.last().state, "absent");
});

Deno.test("TART_HOME is passed to every tart call and the job", async () => {
  const mac = fakeMac();
  mac.dirs.add("/Volumes/vms/tart");
  const args = { tartHome: "/Volumes/vms/tart" };
  await exec("create", {}, mac, ctx(args));
  await exec("start", {}, mac, ctx(args));
  assert(mac.env.every((e) => e.TART_HOME === "/Volumes/vms/tart"));
  assertStringIncludes(
    mac.files.get(plistPath(HOME, "dev", false))!,
    "<key>TART_HOME</key>\n\t\t<string>/Volumes/vms/tart</string>",
  );
});

Deno.test("a missing TART_HOME is refused before tart runs", async () => {
  const mac = fakeMac();
  await assertRejects(
    () => exec("create", {}, mac, ctx({ tartHome: "/Volumes/gone/tart" })),
    Error,
    "is its volume mounted?",
  );
  assertEquals(mac.calls.length, 0);
});

Deno.test("an unsupported machine or missing tart is refused by name", async () => {
  await assertRejects(
    () => exec("sync", {}, fakeMac({ os: "linux" }), ctx()),
    Error,
    "Apple silicon",
  );
  await assertRejects(
    () => exec("sync", {}, fakeMac({ noTart: true }), ctx()),
    Error,
    "brew install",
  );
});

Deno.test("behavior names that tart could read as options are refused", async () => {
  await assertRejects(() => exec("sync", {}, fakeMac(), ctx({}, "-rf")));
  await assertRejects(() => exec("sync", {}, fakeMac(), ctx({}, "a/b")));
});

Deno.test("image references that could be read as options are refused", () => {
  assert(!model.globalArguments.safeParse({ image: "--insecure" }).success);
  assert(!model.globalArguments.safeParse({ image: "a b" }).success);
});

Deno.test("runArgs follows graphics and suspendable", () => {
  const g = (a: Record<string, unknown>) =>
    model.globalArguments.parse({ image: IMAGE, ...a });
  assertEquals(runArgs("dev", g({})), ["run", "dev", "--no-graphics"]);
  assertEquals(runArgs("dev", g({ graphics: true, suspendable: true })), [
    "run",
    "dev",
    "--suspendable",
  ]);
});

Deno.test("records carry an ISO timestamp", async () => {
  const { c } = await created();
  assertMatch(c.last().at, /^\d{4}-\d\d-\d\dT/);
});
