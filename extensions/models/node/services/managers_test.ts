import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import type { CommandResult } from "../../_lib/command.ts";
import { PrivilegeError, type Runner } from "../../_lib/privilege.ts";
import {
  assertWellFormed,
  expandCapability,
  withCapGate,
} from "../../_lib/cap_gate_testing.ts";
import CAPABILITIES from "./capabilities.json" with { type: "json" };
import {
  detectManager,
  launchdEnabled,
  type ManagerContext,
  openrcRunlevels,
  parseLaunchctlPrint,
  parseOpenrcStatus,
  parseSystemctlShow,
  systemdRefusal,
  systemdState,
} from "./managers.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const exit = (code: number, stderr = "", stdout = ""): CommandResult => ({
  code,
  stdout,
  stderr,
});

const BINS = new Set([
  "/usr/bin/systemctl",
  "/sbin/rc-service",
  "/sbin/rc-update",
]);

function ctx(
  table: Record<string, CommandResult>,
  uid = 0,
  calls: string[] = [],
): ManagerContext {
  const run: Runner = (cmd, args) => {
    if (cmd === "stat") {
      return Promise.resolve(
        BINS.has(args.at(-1)!) ||
          [
            "/usr/local/sbin",
            "/usr/local/bin",
            "/usr/sbin",
            "/usr/bin",
            "/sbin",
            "/bin",
          ].includes(args.at(-1)!)
          ? ok("0 755\n")
          : exit(1, "No such file"),
      );
    }
    const key = [cmd, ...args].join(" ");
    calls.push(key);
    const r = table[key];
    return r
      ? Promise.resolve(r)
      : Promise.reject(new Error(`unexpected command: ${key}`));
  };
  return {
    run,
    who: { uid, user: uid === 0 ? "root" : "swamp-worker" },
    readTimeoutMs: 1000,
    actionTimeoutMs: 1000,
  };
}

const probe = (files: Record<string, string>, os = "linux") => ({
  os,
  readTextFile: (path: string) =>
    path in files ? Promise.resolve(files[path]) : Promise.reject(
      new Error(`cat ${path} exited 1: No such file or directory`),
    ),
});

const SHOW =
  "/usr/bin/systemctl show --no-pager --property=Id,LoadState,ActiveState,SubState,UnitFileState,MainPID,Type,Result,SuccessAction,FailureAction,JobTimeoutAction,StartLimitAction,Requires,Wants,BindsTo,Requisite --";
const show = (s: string) => systemdState(parseSystemctlShow(s), "asked");

Deno.test("systemdState normalizes systemctl show", () => {
  assertEquals(
    show(
      "Id=nginx.service\nMainPID=812\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nType=forking\nResult=success\n",
    ),
    {
      name: "nginx.service",
      exists: true,
      state: "running",
      detail: "active (running)",
      enabled: true,
      pid: 812,
      finished: false,
      restarting: false,
    },
  );
  const failed = show(
    "Id=x.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nUnitFileState=disabled\n",
  );
  assertEquals([failed.state, failed.enabled, failed.pid], [
    "failed",
    false,
    null,
  ]);
  const missing = show(
    "Id=ghost.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\n",
  );
  assertEquals([missing.exists, missing.state, missing.enabled], [
    false,
    "unknown",
    null,
  ]);
  assertEquals(
    show("LoadState=loaded\nActiveState=inactive\nUnitFileState=static\n")
      .enabled,
    null,
  );
  assertEquals(
    show(
      "LoadState=masked\nActiveState=inactive\nSubState=dead\nUnitFileState=masked\n",
    ).detail,
    "inactive (dead), masked",
  );
  // The name asked for stands in when systemd reports no Id.
  assertEquals(show("LoadState=loaded\n").name, "asked");
});

Deno.test("a crash-looping unit is failed, not starting", () => {
  assertEquals(
    show(
      "Id=x.service\nLoadState=loaded\nActiveState=activating\nSubState=auto-restart\nResult=exit-code\n",
    ).state,
    "failed",
  );
  assertEquals(
    show(
      "Id=x.service\nLoadState=loaded\nActiveState=activating\nSubState=start\n",
    ).state,
    "starting",
  );
});

Deno.test("a oneshot that ran successfully is finished", () => {
  const done = show(
    "Id=backup.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nType=oneshot\nResult=success\nUnitFileState=static\n",
  );
  assertEquals([done.state, done.finished], ["stopped", true]);
  const broke = show(
    "Id=backup.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nType=oneshot\nResult=exit-code\n",
  );
  assertEquals(broke.finished, false);
});

Deno.test("systemd refuses non-service units, power units, and no-op boot changes", () => {
  const s = (name: string, enabled: boolean | null = true) => ({
    name,
    exists: true,
    state: "stopped" as const,
    detail: null,
    enabled,
    pid: null,
    finished: false,
  });
  for (
    const unit of [
      "poweroff.target",
      "reboot.target",
      "rescue.target",
      "home.mount",
      "dev-sda.swap",
    ]
  ) {
    assertEquals(
      systemdRefusal("start", s(unit))?.includes("not a service"),
      true,
      unit,
    );
  }
  for (
    const unit of [
      "systemd-reboot.service",
      "systemd-poweroff.service",
      "systemd-suspend.service",
    ]
  ) {
    assertEquals(
      systemdRefusal("start", s(unit))?.includes("can power off"),
      true,
      unit,
    );
  }
  for (
    const unit of [
      "nginx.service",
      "docker.socket",
      "fstrim.timer",
      "cups.path",
    ]
  ) {
    assertEquals(systemdRefusal("start", s(unit)), null, unit);
  }
  assertEquals(
    systemdRefusal("enable", s("systemd-journald.service", null), {
      UnitFileState: "static",
    }),
    "systemd-journald.service has no boot setting to change (unit file state static); systemctl enable would do nothing",
  );
  assertEquals(
    systemdRefusal("start", s("systemd-journald.service", null)),
    null,
  );
});

Deno.test("systemd refuses a unit that can take the host down, whatever it is called", () => {
  const s = (name: string) => ({
    name,
    exists: true,
    state: "stopped" as const,
    detail: null,
    enabled: null,
    pid: null,
    finished: false,
  });
  // systemd-exit.service on Debian 13, and a custom unit doing the same.
  for (
    const props of <Record<string, string>[]> [
      {
        SuccessAction: "exit-force",
        Requires: "shutdown.target umount.target final.target",
      },
      { SuccessAction: "none", FailureAction: "reboot" },
      { StartLimitAction: "poweroff-force" },
      { Wants: "sysinit.target reboot.target" },
    ]
  ) {
    assertEquals(
      systemdRefusal("start", s("custom.service"), props)?.includes(
        "can power off",
      ),
      true,
      JSON.stringify(props),
    );
  }
  assertEquals(
    systemdRefusal("start", s("systemd-exit.service"))?.includes(
      "can power off",
    ),
    true,
  );
  assertEquals(
    systemdRefusal("start", s("nginx.service"), {
      SuccessAction: "none",
      FailureAction: "none",
      Requires: "sysinit.target system.slice",
      Wants: "network-online.target",
    }),
    null,
  );
});

Deno.test("auto-restart-queued is crash-looping too, and a linked unit can be enabled", () => {
  const q = show(
    "Id=x.service\nLoadState=loaded\nActiveState=activating\nSubState=auto-restart-queued\n",
  );
  assertEquals([q.state, q.restarting], ["failed", true]);
  assertEquals(
    show(
      "Id=x.service\nLoadState=loaded\nActiveState=inactive\nUnitFileState=linked\n",
    ).enabled,
    false,
  );
});

Deno.test("OpenRC parsers", () => {
  assertEquals(parseOpenrcStatus(" * status: started\n"), "started");
  assertEquals(parseOpenrcStatus("garbage"), null);
  const lines =
    "            sshd | default\n      networking | boot\n        hwclock | boot default\n          crond |\n";
  assertEquals(openrcRunlevels(lines, "sshd"), ["default"]);
  assertEquals(openrcRunlevels(lines, "hwclock"), ["boot", "default"]);
  assertEquals(openrcRunlevels(lines, "crond"), []);
  assertEquals(openrcRunlevels(lines, "nginx"), []);
});

Deno.test("launchd parsers read the service's own fields, not nested ones", () => {
  const print = [
    "gui/501/com.example.agent = {",
    "\tstate = running",
    "\tendpoints = {",
    '\t\t"com.example.port" = {',
    "\t\t\tstate = active",
    "\t\t}",
    "\t}",
    "\tpid = 4242",
    "\tlast exit code = 0",
    "}",
  ].join("\n");
  assertEquals(parseLaunchctlPrint(print), {
    state: "running",
    pid: 4242,
    lastExit: "0",
  });
  const disabled =
    '\t\t"com.a" => enabled\n\t\t"com.b" => disabled\n\t\t"com.c" => true\n\t\t"com.d" => false\n';
  assertEquals(
    ["com.a", "com.b", "com.c", "com.d", "com.e"].map((l) =>
      launchdEnabled(disabled, l)
    ),
    [true, false, false, true, null],
  );
});

Deno.test("detectManager picks systemd, OpenRC, or launchd and refuses others", async () => {
  const c = ctx({});
  assertEquals(
    (await detectManager(probe({ "/proc/1/comm": "systemd\n" }), c)).kind,
    "systemd",
  );
  assertEquals(
    (await detectManager(
      probe({ "/proc/1/comm": "init\n", "/run/openrc/softlevel": "default" }),
      c,
    )).kind,
    "openrc",
  );
  assertEquals((await detectManager(probe({}, "darwin"), c)).kind, "launchd");
  await assertRejects(
    () => detectManager(probe({ "/proc/1/comm": "metal-init\n" }), c),
    Error,
    "unsupported init system: PID 1 is metal-init",
  );
  await assertRejects(
    () => detectManager(probe({}, "freebsd"), c),
    Error,
    "unsupported operating system",
  );
});

Deno.test("detection reports a failed read instead of calling it no OpenRC", async () => {
  await assertRejects(
    () =>
      detectManager({
        os: "linux",
        readTextFile: (p) =>
          p === "/proc/1/comm"
            ? Promise.resolve("init\n")
            : Promise.reject(new Error("cat timed out after 1000ms")),
      }, ctx({})),
    Error,
    "cat timed out",
  );
});

Deno.test("systemd reads unprivileged and acts on the canonical unit through sudo", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    probe({ "/proc/1/comm": "systemd" }),
    ctx(
      {
        [`${SHOW} sshd`]: ok(
          "Id=ssh.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=disabled\nMainPID=9\n",
        ),
        "sudo -n -- /usr/bin/systemctl enable -- ssh.service": ok(),
      },
      1001,
      calls,
    ),
  );
  const s = await m.status("sshd", "system");
  assertEquals([s.name, s.enabled], ["ssh.service", false]);
  await m.act("enable", s, "system");
  assertEquals(calls, [
    `${SHOW} sshd`,
    "sudo -n -- /usr/bin/systemctl enable -- ssh.service",
  ]);
});

Deno.test("a refused systemd action names the command and its output", async () => {
  const m = await detectManager(
    probe({ "/proc/1/comm": "systemd" }),
    ctx({
      "/usr/bin/systemctl start -- web.service": exit(
        1,
        "Job for web.service failed.\n",
      ),
    }),
  );
  await assertRejects(
    () =>
      m.act("start", {
        name: "web.service",
        exists: true,
        state: "stopped",
        detail: null,
        enabled: true,
        pid: null,
        finished: false,
      }, "system"),
    Error,
    "/usr/bin/systemctl start -- web.service exited 1: Job for web.service failed.",
  );
});

Deno.test("OpenRC enables into default and disables out of every boot runlevel", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    probe({ "/proc/1/comm": "init", "/run/openrc/softlevel": "default" }),
    ctx(
      {
        "/sbin/rc-service --exists networking": ok(),
        "/sbin/rc-service networking status": ok(" * status: started\n"),
        "/sbin/rc-update show -v": ok(
          "   networking | boot default\n        nginx |\n",
        ),
        "/sbin/rc-update del networking boot": ok(),
        "/sbin/rc-update del networking default": ok(),
        "/sbin/rc-update add networking default": ok(),
        "/sbin/rc-service --exists ghost": exit(1),
      },
      0,
      calls,
    ),
  );
  const s = await m.status("networking", "system");
  assertEquals([s.state, s.enabled, s.runlevels], ["running", true, [
    "boot",
    "default",
  ]]);
  await m.act("disable", s, "system");
  await m.act("enable", s, "system");
  assertEquals(calls.slice(-3), [
    "/sbin/rc-update del networking boot",
    "/sbin/rc-update del networking default",
    "/sbin/rc-update add networking default",
  ]);
  assertEquals((await m.status("ghost", "system")).exists, false);
});

Deno.test("OpenRC status without a status word is an error", async () => {
  const m = await detectManager(
    probe({ "/proc/1/comm": "init", "/run/openrc/softlevel": "default" }),
    ctx({
      "/sbin/rc-service --exists x": ok(),
      "/sbin/rc-service x status": exit(1, "permission denied"),
      "/sbin/rc-update show -v": ok(""),
    }),
  );
  await assertRejects(
    () => m.status("x", "system"),
    Error,
    "without a status: permission denied",
  );
});

Deno.test("launchd: own-domain changes without sudo, system changes with it", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    probe({}, "darwin"),
    ctx(
      {
        "/bin/launchctl print gui/501/com.example.agent": ok(
          "gui/501/com.example.agent = {\n\tstate = not running\n\tlast exit code = 0\n}\n",
        ),
        "/bin/launchctl print-disabled gui/501": ok(
          '\t\t"com.example.agent" => enabled\n',
        ),
        "/bin/launchctl print system/com.example.daemon": exit(
          113,
          "Could not find service",
        ),
        "/bin/launchctl print-disabled system": ok(""),
        "/bin/launchctl kickstart -k gui/501/com.example.agent": ok(),
        "sudo -n -- /bin/launchctl enable system/com.example.daemon": ok(),
      },
      501,
      calls,
    ),
  );
  const agent = await m.status("com.example.agent", "gui/501");
  assertEquals([agent.state, agent.finished, agent.enabled], [
    "stopped",
    true,
    true,
  ]);
  const daemon = await m.status("com.example.daemon", "system");
  assertEquals([daemon.exists, daemon.detail], [false, "not loaded"]);
  await m.act("restart", agent, "gui/501");
  await m.act("enable", daemon, "system");
  assertEquals(calls.slice(-2), [
    "/bin/launchctl kickstart -k gui/501/com.example.agent",
    "sudo -n -- /bin/launchctl enable system/com.example.daemon",
  ]);
  assertEquals([m.needsExisting("enable"), m.needsExisting("start")], [
    false,
    true,
  ]);
});

Deno.test("launchd print failing other than not-found is an error", async () => {
  const m = await detectManager(
    probe({}, "darwin"),
    ctx({
      "/bin/launchctl print system/x": exit(1, "Operation not permitted"),
      "/bin/launchctl print-disabled system": ok(""),
    }),
  );
  await assertRejects(
    () => m.status("x", "system"),
    Error,
    "exited 1: Operation not permitted",
  );
});

// ------------------------------------------------------------- cap-gate

const CAP_GATE = "/usr/local/libexec/cap-gate";
const STATE = {
  exists: true,
  state: "stopped" as const,
  detail: null,
  enabled: true,
  pid: null,
  finished: false,
};

/** A worker host granting `granted` through cap-gate and nothing in sudoers. */
function capGateCtx(
  table: Record<string, CommandResult>,
  granted: string[],
  capGateCalls: string[] = [],
  calls: string[] = [],
): ManagerContext {
  const c = ctx(table, 1001, calls);
  return {
    ...c,
    run: withCapGate(c.run, CAPABILITIES, granted, capGateCalls),
  };
}

Deno.test("every capability this package defines is one cap-gate accepts", () => {
  assertWellFormed(CAPABILITIES);
});

Deno.test("a granted systemd action runs through cap-gate as the same command", async () => {
  const capGateCalls: string[] = [];
  const calls: string[] = [];
  const m = await detectManager(
    probe({ "/proc/1/comm": "systemd" }),
    capGateCtx(
      { "/usr/bin/systemctl restart -- web.service": ok() },
      ["services.systemd.restart"],
      capGateCalls,
      calls,
    ),
  );
  await m.act("restart", { ...STATE, name: "web.service" }, "system");
  assertEquals(capGateCalls, [
    `sudo -n -- ${CAP_GATE} --list`,
    `sudo -n -- ${CAP_GATE} services.systemd.restart unit=web.service`,
  ]);
  // What cap-gate ran is exactly what sudo would have.
  assertEquals(calls, ["/usr/bin/systemctl restart -- web.service"]);
});

Deno.test("an ungranted systemd action names its capability", async () => {
  const m = await detectManager(
    probe({ "/proc/1/comm": "systemd" }),
    capGateCtx(
      {
        "sudo -n -- /usr/bin/systemctl disable -- web.service": exit(
          1,
          "sudo: a password is required\n",
        ),
      },
      ["services.systemd.restart"],
    ),
  );
  const err = await assertRejects(
    () => m.act("disable", { ...STATE, name: "web.service" }, "system"),
    PrivilegeError,
  );
  assertEquals(err.capability, "services.systemd.disable");
});

Deno.test("OpenRC disables out of each boot runlevel through cap-gate", async () => {
  const capGateCalls: string[] = [];
  const calls: string[] = [];
  const m = await detectManager(
    probe({ "/proc/1/comm": "init", "/run/openrc/softlevel": "default" }),
    capGateCtx(
      {
        "/sbin/rc-update del networking boot": ok(),
        "/sbin/rc-update del networking default": ok(),
        "/sbin/rc-update add networking default": ok(),
        "/sbin/rc-service networking restart": ok(),
      },
      [
        "services.openrc.disable",
        "services.openrc.enable",
        "services.openrc.restart",
      ],
      capGateCalls,
      calls,
    ),
  );
  const s = { ...STATE, name: "networking", runlevels: ["boot", "default"] };
  await m.act("disable", s, "system");
  await m.act("enable", s, "system");
  await m.act("restart", s, "system");
  assertEquals(capGateCalls.filter((c) => !c.endsWith("--list")), [
    `sudo -n -- ${CAP_GATE} services.openrc.disable runlevel=boot service=networking`,
    `sudo -n -- ${CAP_GATE} services.openrc.disable runlevel=default service=networking`,
    `sudo -n -- ${CAP_GATE} services.openrc.enable service=networking`,
    `sudo -n -- ${CAP_GATE} services.openrc.restart service=networking`,
  ]);
  assertEquals(calls, [
    "/sbin/rc-update del networking boot",
    "/sbin/rc-update del networking default",
    "/sbin/rc-update add networking default",
    "/sbin/rc-service networking restart",
  ]);
});

Deno.test("unit and service patterns admit real names and nothing else", () => {
  const unit = (u: string) =>
    expandCapability(CAPABILITIES, ["services.systemd.restart", `unit=${u}`]);
  for (
    const good of [
      "nginx.service",
      "getty@tty1.service",
      "systemd-fsck@dev-disk-by\\x2duuid-0a1b.service",
      "apt-daily.timer",
      "docker.socket",
    ]
  ) {
    assertEquals(unit(good).at(-1), good);
  }
  for (
    const bad of [
      "nginx",
      "../../etc/x.service",
      "a b.service",
      "-x.service",
      "nginx.service;reboot",
    ]
  ) {
    let refused = false;
    try {
      unit(bad);
    } catch {
      refused = true;
    }
    assertEquals(refused, true, bad);
  }
  const svc = (v: string) =>
    expandCapability(CAPABILITIES, [
      "services.openrc.disable",
      `service=${v}`,
      "runlevel=shutdown",
    ]);
  let refused = false;
  try {
    svc("networking");
  } catch {
    refused = true;
  }
  assertEquals(refused, true, "a runlevel outside sysinit/boot/default");
});
