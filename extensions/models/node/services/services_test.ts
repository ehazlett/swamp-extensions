import {
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { CommandResult } from "../../_lib/command.ts";
import {
  alreadyDone,
  model,
  SERVICE_SCHEMA,
  type ServiceHost,
  serviceInstance,
  ServiceSchema,
  shortfall,
} from "./services.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const SHOW =
  "/usr/bin/systemctl show --no-pager --property=Id,LoadState,ActiveState,SubState,UnitFileState,MainPID,Type,Result,SuccessAction,FailureAction,JobTimeoutAction,StartLimitAction,Requires,Wants,BindsTo,Requisite --";

type Unit = {
  id: string;
  load?: string;
  active: string;
  sub?: string;
  file: string;
  type?: string;
};

/** A systemd host whose unit follows the actions applied to it. */
function systemdHost(
  initial: Unit,
  opts: {
    uid?: number;
    refuse?: string;
    stuck?: boolean;
    failWith?: string;
    failQuiet?: string;
    oneshot?: boolean;
  } = {},
) {
  const u = { ...initial };
  const calls: string[] = [];
  let pid = 100;
  const host: ServiceHost = {
    os: "linux",
    hostname: () => "web-01",
    readTextFile: (p) =>
      p === "/proc/1/comm"
        ? Promise.resolve("systemd\n")
        : Promise.reject(new Error(`cat ${p}: No such file`)),
    sleep: () => Promise.resolve(),
    run: (cmd, args) => {
      if (cmd === "stat") {
        return Promise.resolve(
          args.at(-1) === "/usr/bin/systemctl" ||
            [
              "/usr/local/sbin",
              "/usr/local/bin",
              "/usr/sbin",
              "/usr/bin",
              "/sbin",
              "/bin",
            ].includes(args.at(-1)!)
            ? ok("0 755\n")
            : { code: 1, stdout: "", stderr: "No such file" },
        );
      }
      const key = [cmd, ...args].join(" ");
      calls.push(key);
      if (key === "id -u") return Promise.resolve(ok(`${opts.uid ?? 0}\n`));
      if (key === "id -un") {
        return Promise.resolve(ok(opts.uid ? "swamp-worker\n" : "root\n"));
      }
      if (key.startsWith(`${SHOW} `)) {
        return Promise.resolve(ok([
          `Id=${u.id}`,
          `LoadState=${u.load ?? "loaded"}`,
          `ActiveState=${u.active}`,
          `SubState=${u.sub ?? "x"}`,
          `UnitFileState=${u.file}`,
          `MainPID=${u.active === "active" ? pid : 0}`,
          `Type=${u.type ?? "simple"}`,
          "Result=success",
        ].join("\n")));
      }
      const m = /^(?:sudo -n -- )?\/usr\/bin\/systemctl (\w+) -- (\S+)$/.exec(
        key,
      );
      if (m) {
        if (opts.refuse) {
          return Promise.resolve({ code: 1, stdout: "", stderr: opts.refuse });
        }
        if (opts.failQuiet) {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: opts.failQuiet,
          });
        }
        if (opts.failWith) {
          u.active = "failed";
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: opts.failWith,
          });
        }
        if (!opts.stuck) {
          if (m[1] === "start" || m[1] === "restart") {
            pid++;
            u.active = opts.oneshot ? "inactive" : "active";
          }
          if (m[1] === "stop") {
            u.active = "inactive";
            u.sub = "dead";
          }
          if (m[1] === "enable") u.file = "enabled";
          if (m[1] === "disable") u.file = "disabled";
        }
        return Promise.resolve(ok());
      }
      return Promise.reject(new Error(`unexpected command: ${key}`));
    },
    now: () => new Date("2026-11-12T03:00:00Z"),
  };
  return { host, calls, u };
}

const WEB: Unit = { id: "web.service", active: "inactive", file: "enabled" };

function ctx() {
  return createModelTestContext({
    globalArgs: model.globalArguments.parse({}),
    methodName: "status",
  });
}

/** Run any method by name with parsed arguments and a fake host. */
const exec = (
  m: keyof typeof model.methods,
  a: Record<string, unknown>,
  host: ServiceHost,
  context: unknown,
) =>
  (model.methods[m].execute as (
    args: unknown,
    context: unknown,
  ) => Promise<{ dataHandles: { name: string }[] }>)(
    { ...model.methods[m].arguments.parse(a), _host: host },
    context,
  );

const last = (t: ReturnType<typeof ctx>) =>
  ServiceSchema.parse(t.getWrittenResources().at(-1)!.data);

Deno.test("status records the service by its canonical name without changing it", async () => {
  const { host, calls } = systemdHost({ ...WEB, active: "active" });
  const t = ctx();
  await exec("status", { name: "web" }, host, t.context);
  assertEquals(last(t), {
    schema: SERVICE_SCHEMA,
    hostname: "web-01",
    manager: "systemd",
    name: "web.service",
    domain: null,
    exists: true,
    state: "running",
    detail: "active (x)",
    enabled: true,
    pid: 100,
    action: "status",
    changed: false,
    at: "2026-11-12T03:00:00.000Z",
  });
  assertEquals(
    calls.some((c) => / (start|stop|restart|enable|disable) /.test(c)),
    false,
  );
});

Deno.test("web and web.service are one record", async () => {
  const { host } = systemdHost(WEB);
  const t = ctx();
  await exec("status", { name: "web" }, host, t.context);
  await exec("status", { name: "web.service" }, host, t.context);
  const [a, b] = t.getWrittenResources();
  assertEquals(a.name, b.name);
});

Deno.test("start starts a stopped service; a second start does nothing", async () => {
  const { host, calls } = systemdHost(WEB);
  const t = ctx();
  await exec("start", { name: "web" }, host, t.context);
  assertEquals([last(t).state, last(t).changed], ["running", true]);
  await exec("start", { name: "web" }, host, t.context);
  assertEquals(last(t).changed, false);
  assertEquals(calls.filter((c) => c.includes("systemctl start")).length, 1);
});

Deno.test("stop, restart, and disable refuse without confirm and touch nothing", async () => {
  for (const m of ["stop", "restart", "disable"] as const) {
    const { host, calls } = systemdHost({ ...WEB, active: "active" });
    const t = ctx();
    await assertRejects(
      () => exec(m, { name: "web" }, host, t.context),
      Error,
      `pass confirm: true to ${m} web`,
    );
    assertEquals(calls, []);
    assertEquals(t.getWrittenResources(), []);
  }
});

Deno.test("confirmed restart, stop, and disable act", async () => {
  const { host, u } = systemdHost({ ...WEB, active: "active" });
  const t = ctx();
  for (const m of ["restart", "stop", "disable"] as const) {
    await exec(m, { name: "web", confirm: true }, host, t.context);
  }
  assertEquals([u.active, u.file], ["inactive", "disabled"]);
});

Deno.test("start refuses targets and power units, so it cannot shut a host down", async () => {
  for (
    const id of ["poweroff.target", "reboot.target", "systemd-reboot.service"]
  ) {
    const { host, calls } = systemdHost({ ...WEB, id });
    const t = ctx();
    await assertRejects(
      () => exec("start", { name: id }, host, t.context),
      Error,
      "refusing to start",
    );
    assertEquals(calls.some((c) => c.includes("systemctl start")), false, id);
    assertEquals(t.getWrittenResources(), []);
  }
});

Deno.test("enable of a static unit is refused rather than reported as a change", async () => {
  const { host, calls } = systemdHost({
    ...WEB,
    id: "systemd-journald.service",
    file: "static",
  });
  const t = ctx();
  await assertRejects(
    () => exec("enable", { name: "systemd-journald" }, host, t.context),
    Error,
    "has no boot setting to change (unit file state static)",
  );
  assertEquals(calls.some((c) => c.includes("systemctl enable")), false);
});

Deno.test("a oneshot that runs to completion is a successful start", async () => {
  const { host } = systemdHost(
    { ...WEB, id: "backup.service", type: "oneshot", file: "static" },
    { oneshot: true },
  );
  const t = ctx();
  await exec("start", { name: "backup" }, host, t.context);
  assertEquals([last(t).state, last(t).changed], ["stopped", true]);
});

Deno.test("an action that does not take effect fails after recording the state", async () => {
  const { host } = systemdHost(WEB, { stuck: true });
  const t = ctx();
  await assertRejects(
    () => exec("start", { name: "web" }, host, t.context),
    Error,
    "web.service on web-01 is inactive (x) after start",
  );
  assertEquals([last(t).state, last(t).changed], ["stopped", true]);
});

Deno.test("an action whose command fails still records the state it left", async () => {
  const { host } = systemdHost({ ...WEB, active: "active" }, {
    failWith:
      "Job for web.service failed because the control process exited with error code.",
  });
  const t = ctx();
  await assertRejects(
    () => exec("restart", { name: "web", confirm: true }, host, t.context),
    Error,
    "Job for web.service failed",
  );
  assertEquals(last(t).state, "failed");
});

Deno.test("a missing sudoers rule fails with the line to grant and records nothing", async () => {
  const { host } = systemdHost(WEB, {
    uid: 1001,
    refuse: "sudo: a password is required\n",
  });
  const t = ctx();
  await assertRejects(
    () => exec("start", { name: "web" }, host, t.context),
    Error,
    "swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl",
  );
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("acting on an unknown service fails; asking its status does not", async () => {
  const { host } = systemdHost({
    ...WEB,
    id: "ghost.service",
    load: "not-found",
  });
  const t = ctx();
  await assertRejects(
    () => exec("start", { name: "ghost" }, host, t.context),
    Error,
    "systemd has no service ghost on web-01",
  );
  await exec("status", { name: "ghost" }, host, t.context);
  assertEquals(last(t).exists, false);
});

/** A macOS host with one job in gui/501 that exits some polls after SIGTERM. */
function launchdHost(
  opts: { keepAlive?: boolean; exitAfterPolls?: number } = {},
) {
  let running = true;
  let pid = 4242;
  let polls = -1;
  const host: ServiceHost = {
    os: "darwin",
    hostname: () => "dhcp-name",
    readTextFile: () => Promise.reject(new Error("unused")),
    sleep: () => Promise.resolve(),
    now: () => new Date("2026-11-12T03:00:00Z"),
    run: (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      if (key === "id -u") return Promise.resolve(ok("501\n"));
      if (key === "id -un") return Promise.resolve(ok("operator\n"));
      if (key === "/usr/sbin/scutil --get HostName") {
        return Promise.resolve({ code: 1, stdout: "", stderr: "not set" });
      }
      if (key === "/usr/sbin/scutil --get LocalHostName") {
        return Promise.resolve(ok("studio\n"));
      }
      if (key === "/bin/launchctl print-disabled gui/501") {
        return Promise.resolve(ok(""));
      }
      if (key === "/bin/launchctl print gui/501/com.example.agent") {
        if (polls >= 0 && ++polls >= (opts.exitAfterPolls ?? 0)) {
          if (opts.keepAlive) pid = 5151;
          else running = false;
        }
        return Promise.resolve(ok(
          running
            ? `x = {\n\tstate = running\n\tpid = ${pid}\n}\n`
            : "x = {\n\tstate = not running\n\tlast exit code = 0\n}\n",
        ));
      }
      if (key === "/bin/launchctl kill SIGTERM gui/501/com.example.agent") {
        polls = 0;
        return Promise.resolve(ok());
      }
      return Promise.reject(new Error(`unexpected command: ${key}`));
    },
  };
  return host;
}

Deno.test("launchd stop waits for the job to exit", async () => {
  const t = ctx();
  await exec(
    "stop",
    { name: "com.example.agent", domain: "gui/501", confirm: true },
    launchdHost({ exitAfterPolls: 3 }),
    t.context,
  );
  assertEquals([last(t).hostname, last(t).state, last(t).domain], [
    "studio.local",
    "stopped",
    "gui/501",
  ]);
});

Deno.test("launchd stop of a KeepAlive job blames KeepAlive only when it respawned", async () => {
  const t = ctx();
  await assertRejects(
    () =>
      exec(
        "stop",
        { name: "com.example.agent", domain: "gui/501", confirm: true },
        launchdHost({ keepAlive: true }),
        t.context,
      ),
    Error,
    "pid 4242 became 5151",
  );
});

Deno.test("service instances are unique across domains, sanitised characters, and separators", async () => {
  const names = await Promise.all([
    serviceInstance("web", null, "01-nginx.service"),
    serviceInstance("web-01", null, "nginx.service"),
    serviceInstance("h", null, "getty@tty1.service"),
    serviceInstance("h", null, "getty-tty1.service"),
    serviceInstance("mac", "system", "homebrew.mxcl.postgresql"),
    serviceInstance("mac", "gui/501", "homebrew.mxcl.postgresql"),
  ]);
  assertEquals(new Set(names).size, names.length);
  assertEquals(names[1].startsWith("web-01--nginx.service-"), true);
  assertNotEquals(names[4], names[5]);
});

Deno.test("names that could be read as options or paths are rejected", () => {
  for (const name of ["-H", "--now", "a b", "../x", "x;y", ""]) {
    assertEquals(
      model.methods.status.arguments.safeParse({ name }).success,
      false,
      name,
    );
  }
  for (
    const name of ["sshd", "getty@tty1.service", "com.apple.Finder", "a:b"]
  ) {
    assertEquals(
      model.methods.status.arguments.safeParse({ name }).success,
      true,
    );
  }
  for (const domain of ["gui/", "pid/1", "system/x", "gui/501 "]) {
    assertEquals(
      model.methods.status.arguments.safeParse({ name: "x", domain }).success,
      false,
      domain,
    );
  }
});

Deno.test("alreadyDone and shortfall", () => {
  const s = (
    state: "running" | "stopped" | "failed" | "stopping",
    enabled: boolean | null,
    pid: number | null = null,
    finished = false,
  ) => ({
    name: "x",
    exists: true,
    state,
    detail: null,
    enabled,
    pid,
    finished,
  });
  assertEquals(alreadyDone("start", s("running", null)), true);
  assertEquals(alreadyDone("stop", s("failed", null)), true);
  assertEquals(alreadyDone("restart", s("running", true)), false);
  assertEquals(
    shortfall("start", s("stopped", null), s("stopped", null, null, true)),
    null,
  );
  assertEquals(
    shortfall("stop", s("running", null, 1), s("running", null, 1)),
    "is running after stop",
  );
  assertEquals(
    shortfall("enable", s("stopped", null), s("stopped", null)),
    "is without a boot setting after enable",
  );
  assertEquals(
    shortfall("disable", s("stopped", true), s("stopped", false)),
    null,
  );
});

Deno.test("stop acts on a crash-looping unit instead of calling it stopped", async () => {
  const { host, calls } = systemdHost({
    ...WEB,
    active: "activating",
    sub: "auto-restart",
  });
  const t = ctx();
  await exec("stop", { name: "web", confirm: true }, host, t.context);
  assertEquals(calls.some((c) => c.includes("systemctl stop")), true);
  assertEquals([last(t).state, last(t).changed], ["stopped", true]);
});

Deno.test("a failed action that changed nothing records changed: false", async () => {
  const { host } = systemdHost(WEB, {
    failQuiet: "Failed to enable unit: Unit file web.service is masked.",
  });
  const t = ctx();
  await assertRejects(
    () => exec("start", { name: "web" }, host, t.context),
    Error,
    "is masked",
  );
  assertEquals([last(t).state, last(t).changed], ["stopped", false]);
});
