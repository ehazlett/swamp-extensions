import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { fakeMac, type FakeOptions, HOME, MACOS } from "./_lib/fake_testing.ts";
import {
  type BootstrapRecord,
  BootstrapSchema,
  type ExecRecord,
  ExecSchema,
  type GlobalArgs,
  GlobalArgsSchema,
  legacyLogPath,
  legacyPlistPath,
  logPath,
  model,
  plistPath,
  runArgs,
  VM_SCHEMA,
  type VmRecord,
  VmSchema,
} from "./vm.ts";
import { GlobalArgsSchema as HostArgs } from "./host.ts";
import { renderPlist } from "./_lib/launchd.ts";
import { GlobalArgsSchema as ImageArgs } from "./image.ts";

const IMAGE = "ghcr.io/cirruslabs/macos-sequoia-base:latest";
const LABEL = "dev.ehazlett.tart.dev";

/** A context for the behavior `dev` that keeps what it writes. */
function ctx(args: Record<string, unknown> = {}, name = "dev") {
  const written: VmRecord[] = [];
  const execs: ExecRecord[] = [];
  const boots: BootstrapRecord[] = [];
  const warnings: string[] = [];
  return {
    written,
    execs,
    boots,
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
        if (_spec === "exec") execs.push(ExecSchema.parse(data));
        else if (_spec === "bootstrap") boots.push(BootstrapSchema.parse(data));
        else written.push(VmSchema.parse(data));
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
  assert(
    mac.calls.includes(`/opt/homebrew/bin/tart clone ${IMAGE} _creating.dev`),
  );
  assert(
    mac.calls.includes(
      "/opt/homebrew/bin/tart set _creating.dev --cpu 6 --memory 16384 --disk-size 80",
    ),
  );
  assert(mac.calls.includes("/opt/homebrew/bin/tart rename _creating.dev dev"));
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

Deno.test("create that fails to set the VM up leaves no VM under its name", async () => {
  const mac = fakeMac();
  // The image's disk is 50 GB; a disk cannot shrink.
  await assertRejects(
    () => exec("create", {}, mac, ctx({ diskGb: 20 })),
    Error,
    "disk can only grow",
  );
  assertEquals([...mac.vms.keys()], []);
  // A re-run with good arguments builds it afresh.
  await exec("create", {}, mac, ctx());
  assertEquals([...mac.vms.keys()], ["dev"]);
});

Deno.test("create clears a staging VM an interrupted create left", async () => {
  const { mac } = await created();
  mac.vms.set("_creating.dev", mac.vms.get("dev")!);
  mac.vms.delete("dev");
  await exec("create", {}, mac, ctx());
  assert(mac.calls.includes("/opt/homebrew/bin/tart delete _creating.dev"));
  assertEquals([...mac.vms.keys()], ["dev"]);
});

Deno.test("a job loaded before a GUI login is followed into the user domain", async () => {
  const opts = { noGui: true };
  const mac = fakeMac(opts);
  await exec("create", {}, mac, ctx());
  await exec("start", {}, mac, ctx());
  assertEquals(mac.jobs.get(LABEL)!.domain, "user/501");
  opts.noGui = false;
  const c = ctx({ stopTimeoutSeconds: 5 });
  await exec("stop", { confirm: true }, mac, c);
  assertEquals(c.last().supervisor.domain, "user/501");
  assertEquals(mac.vms.get("dev")!.state, "stopped");
  assertEquals(mac.jobs.size, 0);
  // Gracefully: the power button, not a forced stop.
  assert(!mac.calls.some((x) => / stop dev /.test(x)));
});

Deno.test("autostart is refused outside the gui domain", async () => {
  const { mac } = await created({ noGui: true });
  await assertRejects(
    () => exec("start", {}, mac, ctx({ autostart: true })),
    Error,
    "autostart needs the gui domain",
  );
  assertEquals(mac.jobs.size, 0);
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

Deno.test("stop asks the guest to shut down and unloads its job", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx({ stopTimeoutSeconds: 30 }));
  const c = ctx({ stopTimeoutSeconds: 30 });
  await exec("stop", { confirm: true }, mac, c);
  assert(mac.calls.includes(`/bin/launchctl kill SIGUSR2 gui/501/${LABEL}`));
  // tart stop pulls the plug; a guest that shuts down needs no forcing.
  assert(!mac.calls.some((x) => x.includes("tart stop")));
  assertEquals(c.warnings, []);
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

Deno.test("stop forces off a guest that ignores the shutdown request", async () => {
  const { mac } = await created({ ignoresShutdown: true });
  await exec("start", {}, mac, ctx());
  const c = ctx({ stopTimeoutSeconds: 20 });
  const t0 = mac.host.now().getTime();
  await exec("stop", { confirm: true }, mac, c);
  assert(mac.host.now().getTime() - t0 >= 20_000);
  assert(mac.calls.includes("/opt/homebrew/bin/tart stop dev --timeout 5"));
  assertEquals(c.last().state, "stopped");
  assert(c.warnings.some((w) => /forcing it off/.test(w)));
  assert(c.warnings.some((w) => /without a password/.test(w)));
});

Deno.test("update applies changed settings to a stopped VM", async () => {
  const { mac } = await created();
  const c = ctx({ cpu: 8, memoryMb: 16384, diskGb: 80 });
  await exec("update", {}, mac, c);
  assertEquals(
    [c.last().cpu, c.last().memoryMb, c.last().diskGb, c.last().changed],
    [8, 16384, 80, true],
  );
  const again = ctx({ cpu: 8, memoryMb: 16384, diskGb: 80 });
  await exec("update", {}, mac, again);
  assertEquals(again.last().changed, false);
});

Deno.test("update refuses a running VM and a shrinking disk", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  await assertRejects(
    () => exec("update", {}, mac, ctx({ cpu: 8 })),
    Error,
    "stop it first to apply --cpu 8",
  );
  await assertRejects(
    () => exec("update", {}, mac, ctx({ diskGb: 20 })),
    Error,
    "can only grow",
  );
  assertEquals(mac.vms.get("dev")!.cpu, MACOS.cpu);
});

Deno.test("ip waits for and records the guest's address", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx({ ipResolver: "agent" });
  await exec("ip", { waitSeconds: 30 }, mac, c);
  assertEquals([c.last().action, c.last().ip], ["ip", "192.168.64.3"]);
  assert(
    mac.calls.includes(
      "/opt/homebrew/bin/tart ip dev --wait 30 --resolver agent",
    ),
  );
});

Deno.test("records of a running VM carry its address, stopped ones none", async () => {
  const { mac } = await created();
  const c = ctx();
  await exec("start", {}, mac, c);
  assertEquals(c.last().ip, "192.168.64.3");
  await exec("stop", { confirm: true }, mac, c);
  assertEquals(c.last().ip, null);
});

Deno.test("ip fails when the guest has no address, or is stopped", async () => {
  const { mac } = await created({ ip: null });
  await assertRejects(() => exec("ip", {}, mac, ctx()), Error, "start it");
  await exec("start", {}, mac, ctx());
  await assertRejects(
    () => exec("ip", { waitSeconds: 1 }, mac, ctx()),
    Error,
    "no IP address after 1s",
  );
});

const said = (stdout: string, code = 0, stderr = "") => ({
  code,
  stdout,
  stderr,
});

Deno.test("exec runs a command with its environment and records it", async () => {
  const { mac } = await created({
    guest: (argv) => argv.at(-1) === "uname" ? said("Darwin\n") : said(""),
  });
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await exec("exec", { command: ["uname"], env: { B: "2", A: "1" } }, mac, c);
  assertEquals(mac.guestCalls.at(-1), [
    "dev",
    "/usr/bin/env",
    "A=1",
    "B=2",
    "uname",
  ]);
  const r = c.execs[0];
  assertEquals([r.command, r.envNames, r.exitCode, r.stdout], [
    ["uname"],
    ["A", "B"],
    0,
    "Darwin\n",
  ]);
  // Values may be secrets; only their names are kept.
  assert(!JSON.stringify(r).includes("A=1"));
});

Deno.test("exec runs a script with the shell", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  await exec("exec", { script: "echo hi", shell: "/bin/bash" }, mac, ctx());
  assertEquals(mac.guestCalls.at(-1), ["dev", "/bin/bash", "-c", "echo hi"]);
});

Deno.test("exec fails on a non-zero exit unless allowed, recording it either way", async () => {
  const { mac } = await created({
    guest: (argv) => argv[0] === "true" ? said("") : said("", 3, "nope\n"),
  });
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await assertRejects(
    () => exec("exec", { command: ["false"] }, mac, c),
    Error,
    "exited 3 in VM dev: nope",
  );
  await exec("exec", { command: ["false"], allowFailure: true }, mac, c);
  assertEquals(c.execs.map((r) => r.exitCode), [3, 3]);
});

Deno.test("exec that times out says it may still be running", async () => {
  const { mac } = await created({
    guest: (argv) => argv[0] === "true" ? said("") : "hang",
  });
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await assertRejects(
    () =>
      exec("exec", { command: ["sleep", "999"], timeoutSeconds: 5 }, mac, c),
    Error,
    "may still be running",
  );
  assertEquals([c.execs[0].timedOut, c.execs[0].exitCode], [true, null]);
});

Deno.test("exec refuses bad requests before touching the guest", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  await assertRejects(
    () => exec("exec", {}, mac, ctx()),
    Error,
    "exactly one of command or script",
  );
  await assertRejects(
    () => exec("exec", { command: ["-x"] }, mac, ctx()),
    Error,
    'must not start with "-"',
  );
  assertEquals(mac.guestCalls.filter((g) => g[1] !== "true"), []);
});

Deno.test("exec without a guest agent says the image needs one", async () => {
  const { mac } = await created({ noAgent: true });
  await exec("start", {}, mac, ctx());
  await assertRejects(
    () =>
      exec("exec", { command: ["true"] }, mac, ctx({ agentTimeoutMs: 10_000 })),
    Error,
    "needs tart-guest-agent",
  );
});

Deno.test("exec on a stopped VM says to start it", async () => {
  const { mac } = await created();
  await assertRejects(
    () => exec("exec", { command: ["true"] }, mac, ctx()),
    Error,
    "is stopped; start it first",
  );
});

/** A guest where `test -x /opt/tool` holds once the tool step has run. */
function toolGuest(failOn?: string) {
  let installed = false;
  return (argv: string[]) => {
    const script = argv.at(-1)!;
    if (script === "test -x /opt/tool") return said("", installed ? 0 : 1);
    if (script === failOn) return said("", 2, "boom\n");
    if (script === "install tool") installed = true;
    return said("done\n");
  };
}

const STEPS = [
  { name: "tool", run: "install tool", unless: "test -x /opt/tool" },
  { name: "config", run: "write config", env: { MODE: "ci" } },
];

Deno.test("bootstrap runs steps in order and skips those already done", async () => {
  const { mac } = await created({ guest: toolGuest() });
  await exec("start", {}, mac, ctx());
  const c = ctx({ bootstrap: STEPS });
  await exec("bootstrap", {}, mac, c);
  assertEquals(c.boots[0].ok, true);
  assertEquals(c.boots[0].steps.map((s) => s.status), ["ran", "ran"]);
  assertEquals(mac.guestCalls.at(-1), [
    "dev",
    "/usr/bin/env",
    "MODE=ci",
    "/bin/sh",
    "-c",
    "write config",
  ]);
  await exec("bootstrap", {}, mac, c);
  assertEquals(c.boots[1].steps.map((s) => s.status), ["skipped", "ran"]);
});

Deno.test("bootstrap stops at the first failing step", async () => {
  const { mac } = await created({ guest: toolGuest("install tool") });
  await exec("start", {}, mac, ctx());
  const c = ctx({ bootstrap: STEPS });
  await assertRejects(
    () => exec("bootstrap", {}, mac, c),
    Error,
    'bootstrap step "tool" exited 2 in VM dev: boom',
  );
  assertEquals(c.boots[0].ok, false);
  assertEquals(c.boots[0].steps.map((s) => s.status), ["failed", "notRun"]);
  assert(!mac.guestCalls.some((g) => g.at(-1) === "write config"));
});

Deno.test("bootstrap's steps argument replaces the behavior's", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx({ bootstrap: STEPS });
  await exec("bootstrap", { steps: [{ name: "only", run: "echo" }] }, mac, c);
  assertEquals(c.boots[0].steps.map((s) => s.name), ["only"]);
});

Deno.test("bootstrap with no steps does nothing but record it", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await exec("bootstrap", {}, mac, c);
  assertEquals([c.boots[0].ok, c.boots[0].steps], [true, []]);
  assertEquals(mac.guestCalls, []);
});

Deno.test("bootstrap step names must be unique", () => {
  const r = model.globalArguments.safeParse({
    image: IMAGE,
    bootstrap: [{ name: "a", run: "x" }, { name: "a", run: "y" }],
  });
  assert(!r.success);
  assertStringIncludes(r.error.message, "used twice");
});

const UBUNTU = { ...MACOS, os: "linux" as const };

Deno.test("stop shuts a macOS guest down through its agent", async () => {
  const { mac } = await created();
  await exec("start", {}, mac, ctx());
  const c = ctx();
  await exec("stop", { confirm: true }, mac, c);
  assertEquals(mac.guestCalls.at(-1), [
    "dev",
    "sudo",
    "-n",
    "/sbin/shutdown",
    "-h",
    "now",
  ]);
  assertEquals([c.last().state, c.warnings], ["stopped", []]);
  assert(!mac.calls.some((x) => x.includes("tart stop")));
});

Deno.test("stop presses a Linux guest's power button, without its agent", async () => {
  const { mac } = await created({ images: { [IMAGE]: UBUNTU } });
  await exec("start", {}, mac, ctx());
  await exec("stop", { confirm: true }, mac, ctx());
  assertEquals(mac.guestCalls, []);
  assert(mac.calls.includes(`/bin/launchctl kill SIGUSR2 gui/501/${LABEL}`));
});

Deno.test("stop asks again a guest that misses the first request", async () => {
  const { mac } = await created({ images: { [IMAGE]: UBUNTU } });
  await exec("start", {}, mac, ctx());
  // Still booting: the first press is lost.
  let presses = 0;
  const run = mac.host.run;
  mac.host.run = (cmd, args, t, o) => {
    if (args[0] === "kill" && ++presses === 1) {
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    return run(cmd, args, t, o);
  };
  const c = ctx();
  await exec("stop", { confirm: true }, mac, c);
  assertEquals([presses, c.last().state, c.warnings], [2, "stopped", []]);
});

Deno.test("optional global arguments read null as unset, for workflows", () => {
  const g = GlobalArgsSchema.parse({
    image: "ghcr.io/cirruslabs/ubuntu:latest",
    worker: null,
    cpu: null,
    memoryMb: null,
    diskGb: null,
    display: null,
    tartHome: null,
  });
  for (
    const k of ["worker", "cpu", "memoryMb", "diskGb", "display", "tartHome"]
  ) {
    assertEquals((g as Record<string, unknown>)[k], undefined, k);
  }
  assertEquals(GlobalArgsSchema.parse({ image: "x", cpu: 4 }).cpu, 4);
  assertEquals(
    GlobalArgsSchema.safeParse({ image: "x", cpu: 0 }).success,
    false,
  );
  assertEquals(HostArgs.parse({ tartHome: null }).tartHome, undefined);
  assertEquals(ImageArgs.parse({ worker: null }).worker, undefined);
});

// An install made by an earlier version, under com.ehazlett.tart.

const OLD = "com.ehazlett.tart.dev";

/**
 * VM `dev`'s job as an earlier version wrote it: its plist under the old
 * label and state directory (or the old LaunchAgent), loaded in `domain`,
 * which starts the VM.
 */
async function oldJob(
  mac: ReturnType<typeof fakeMac>,
  { autostart = false, domain = "gui/501", label = OLD } = {},
) {
  const path = label === OLD
    ? legacyPlistPath(HOME, "dev", autostart)
    : plistPath(HOME, "dev", autostart);
  mac.files.set(
    path,
    renderPlist({
      label,
      program: "/opt/homebrew/bin/tart",
      args: ["run", "dev", "--no-graphics"],
      env: {},
      log: label === OLD ? legacyLogPath(HOME, "dev") : logPath(HOME, "dev"),
      runAtLoad: true,
    }),
  );
  const r = await mac.host.run(
    "/bin/launchctl",
    ["bootstrap", domain, path],
    1000,
  );
  assertEquals(r.code, 0);
  return path;
}

Deno.test("the new names are spelled out", () => {
  assertEquals(LABEL, "dev.ehazlett.tart.dev");
  assertEquals(
    plistPath(HOME, "dev", false),
    `${HOME}/Library/Application Support/dev.ehazlett.tart/launchd/dev.ehazlett.tart.dev.plist`,
  );
  assertEquals(
    plistPath(HOME, "dev", true),
    `${HOME}/Library/LaunchAgents/dev.ehazlett.tart.dev.plist`,
  );
  assertEquals(
    logPath(HOME, "dev"),
    `${HOME}/Library/Application Support/dev.ehazlett.tart/logs/dev.log`,
  );
  assertEquals(
    legacyPlistPath(HOME, "dev", false),
    `${HOME}/Library/Application Support/com.ehazlett.tart/launchd/com.ehazlett.tart.dev.plist`,
  );
  assertEquals(
    legacyLogPath(HOME, "dev"),
    `${HOME}/Library/Application Support/com.ehazlett.tart/logs/dev.log`,
  );
});

Deno.test("an old-label VM is seen running by sync and left as is by start", async () => {
  const { mac } = await created();
  const path = await oldJob(mac);
  const c = ctx();
  await exec("sync", {}, mac, c);
  assertEquals(c.last().state, "running");
  assertEquals(c.last().supervisor.label, OLD);
  assertEquals(c.last().supervisor.plist, path);
  assertEquals(c.last().supervisor.state, "running");
  // start does nothing to a running VM: only a restart moves it.
  const before = mac.calls.length;
  const s = ctx();
  await exec("start", {}, mac, s);
  assertEquals([s.last().changed, s.last().supervisor.label], [false, OLD]);
  assertEquals(s.warnings, []);
  assert(!mac.calls.slice(before).some((x) => / (bootstrap|bootout) /.test(x)));
  assert(mac.jobs.has(OLD));
});

Deno.test("stop of an old-label VM presses its power button and removes its plist", async () => {
  const { mac } = await created();
  const path = await oldJob(mac);
  const c = ctx();
  await exec("stop", { confirm: true }, mac, c);
  assert(mac.calls.includes(`/bin/launchctl kill SIGUSR2 gui/501/${OLD}`));
  assert(!mac.calls.some((x) => x.includes("tart stop")));
  assertEquals(mac.vms.get("dev")!.state, "stopped");
  assertEquals(mac.jobs.size, 0);
  assert(!mac.files.has(path));
  assertEquals(c.last().supervisor.loaded, false);
});

Deno.test("stop and suspend keep an old autostart VM's LaunchAgent", async () => {
  const { mac } = await created({}, { autostart: true });
  const agent = await oldJob(mac, { autostart: true });
  assertEquals(agent, `${HOME}/Library/LaunchAgents/${OLD}.plist`);
  await exec("stop", { confirm: true }, mac, ctx({ autostart: true }));
  assert(mac.files.has(agent));
  assertEquals(mac.jobs.size, 0);
  // A login loads it again under the old label; suspend keeps it too.
  await oldJob(mac, { autostart: true });
  const args = { autostart: true, suspendable: true };
  await exec("suspend", { confirm: true }, mac, ctx(args));
  assertEquals(mac.vms.get("dev")!.state, "suspended");
  assert(mac.files.has(agent));
  assertEquals(mac.jobs.size, 0);
  // The next start moves it to the new LaunchAgent.
  const c = ctx(args);
  await exec("start", {}, mac, c);
  assert(!mac.files.has(agent));
  assert(mac.files.has(plistPath(HOME, "dev", true)));
  assertEquals([...mac.jobs.keys()], [LABEL]);
  assertEquals(c.last().supervisor.label, LABEL);
});

Deno.test("restart of a running old-label VM moves it to the new label", async () => {
  const { mac } = await created();
  const old = await oldJob(mac);
  const c = ctx();
  await exec("restart", { confirm: true }, mac, c);
  assertEquals(c.last().state, "running");
  assertEquals([...mac.jobs.keys()], [LABEL]);
  assertEquals(c.last().supervisor.label, LABEL);
  assertEquals(c.last().supervisor.plist, plistPath(HOME, "dev", false));
  assert(!mac.files.has(old));
  assertStringIncludes(
    mac.files.get(plistPath(HOME, "dev", false))!,
    `<string>${logPath(HOME, "dev")}</string>`,
  );
});

Deno.test("an old-label job in the user domain is followed there", async () => {
  const { mac } = await created();
  await oldJob(mac, { domain: "user/501" });
  const c = ctx({ stopTimeoutSeconds: 5 });
  await exec("stop", { confirm: true }, mac, c);
  assertEquals(c.last().supervisor.domain, "user/501");
  assert(mac.calls.includes(`/bin/launchctl kill SIGUSR2 user/501/${OLD}`));
  assertEquals(mac.jobs.size, 0);
  assert(!mac.calls.some((x) => / stop dev /.test(x)));
});

Deno.test("with jobs under both labels, the one running the VM is acted on", async () => {
  const { mac } = await created();
  // A new job loaded in gui/ that never ran, and the old one running in user/.
  await oldJob(mac, { domain: "user/501" });
  mac.files.set(plistPath(HOME, "dev", false), "");
  mac.jobs.set(LABEL, {
    domain: "gui/501",
    plist: plistPath(HOME, "dev", false),
    state: "not running",
    pid: null,
    lastExit: "1",
  });
  const sync = ctx();
  await exec("sync", {}, mac, sync);
  assertEquals(
    [sync.last().supervisor.label, sync.last().supervisor.domain],
    [OLD, "user/501"],
  );
  await exec("stop", { confirm: true }, mac, ctx({ stopTimeoutSeconds: 5 }));
  assert(mac.calls.includes(`/bin/launchctl kill SIGUSR2 user/501/${OLD}`));
  assert(!mac.calls.some((x) => / stop dev /.test(x)));
  assertEquals(mac.jobs.size, 0);
  // Both loaded, neither running: the new label is acted on and reported.
  // The old one first in domain order (gui/), the new one in user/.
  await oldJob(mac);
  await oldJob(mac, { label: LABEL, domain: "user/501" });
  for (const j of mac.jobs.values()) {
    Object.assign(j, { state: "not running", pid: null, lastExit: "0" });
  }
  mac.vms.get("dev")!.state = "stopped";
  const both = ctx();
  await exec("sync", {}, mac, both);
  assertEquals(
    [both.last().supervisor.label, both.last().supervisor.domain],
    [LABEL, "user/501"],
  );
  await exec("stop", { confirm: true }, mac, ctx());
  assertEquals(mac.jobs.size, 0);
  // With neither loaded, the new label is reported.
  const after = ctx();
  await exec("sync", {}, mac, after);
  assertEquals(after.last().supervisor.label, LABEL);
});

Deno.test("delete of an old-label VM removes its job, plists, and logs in both places", async () => {
  const { mac } = await created();
  const old = await oldJob(mac);
  mac.files.set(legacyLogPath(HOME, "dev"), "old log\n");
  mac.files.set(logPath(HOME, "dev"), "new log\n");
  mac.files.set(legacyPlistPath(HOME, "dev", true), "");
  await exec("delete", { confirm: true }, mac, ctx());
  assertEquals(mac.vms.size, 0);
  assertEquals(mac.jobs.size, 0);
  for (
    const p of [
      old,
      legacyPlistPath(HOME, "dev", true),
      legacyLogPath(HOME, "dev"),
      logPath(HOME, "dev"),
    ]
  ) assert(!mac.files.has(p), p);
});
