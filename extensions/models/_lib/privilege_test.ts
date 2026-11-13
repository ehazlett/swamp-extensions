import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import type { CommandResult } from "./command.ts";
import {
  identity,
  PrivilegeError,
  runAsRoot,
  type Runner,
  sudoersEscape,
  trustedPath,
} from "./privilege.ts";
import { darwinNodeName, nodeName } from "./node.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

/** System binaries present, as `stat -L -c '%u %a'` would report them. */
const BINS: Record<string, string> = {
  "/usr/bin/systemctl": "0 755",
  "/sbin/rc-service": "0 755",
};

function runner(
  table: Record<string, CommandResult>,
  calls: string[] = [],
  bins: Record<string, string> = BINS,
): Runner {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    if (cmd === "stat") {
      const path = args.at(-1)!;
      return Promise.resolve(
        path in bins ? ok(`${bins[path]}\n`) : [
            "/usr/local/sbin",
            "/usr/local/bin",
            "/usr/sbin",
            "/usr/bin",
            "/sbin",
            "/bin",
          ].includes(path)
          ? ok("0 755\n")
          : { code: 1, stdout: "", stderr: "No such file or directory" },
      );
    }
    calls.push(key);
    const r = table[key];
    return r
      ? Promise.resolve(r)
      : Promise.reject(new Error(`unexpected command: ${key}`));
  };
}

Deno.test("identity reads uid and account name", async () => {
  const who = await identity(
    runner({ "id -u": ok("1001\n"), "id -un": ok("swamp-worker\n") }),
    1000,
  );
  assertEquals(who, { uid: 1001, user: "swamp-worker" });
});

Deno.test("identity rejects garbage", async () => {
  await assertRejects(
    () =>
      identity(runner({ "id -u": ok("nope\n"), "id -un": ok("x\n") }), 1000),
    Error,
    "id -u failed",
  );
});

Deno.test("root runs directly, without sudo, by absolute path", async () => {
  const calls: string[] = [];
  await runAsRoot(
    runner({ "/usr/bin/systemctl start -- web": ok() }, calls),
    { uid: 0, user: "root" },
    "systemctl",
    ["start", "--", "web"],
    1000,
  );
  assertEquals(calls, ["/usr/bin/systemctl start -- web"]);
});

Deno.test("a non-root worker escalates with sudo -n and an absolute path", async () => {
  const calls: string[] = [];
  const r = await runAsRoot(
    runner({
      "sudo -n -- /usr/bin/systemctl start -- web": ok("done"),
    }, calls),
    { uid: 1001, user: "swamp-worker" },
    "systemctl",
    ["start", "--", "web"],
    1000,
  );
  assertEquals(r.stdout, "done");
  assertEquals(calls.at(-1), "sudo -n -- /usr/bin/systemctl start -- web");
});

Deno.test("an absolute command is not resolved again", async () => {
  const calls: string[] = [];
  await runAsRoot(
    runner({ "sudo -n -- /bin/launchctl kickstart system/x": ok() }, calls),
    { uid: 501, user: "hatter" },
    "/bin/launchctl",
    ["kickstart", "system/x"],
    1000,
  );
  assertEquals(calls, ["sudo -n -- /bin/launchctl kickstart system/x"]);
});

Deno.test("a missing sudoers rule names the line to grant", async () => {
  for (
    const stderr of [
      "sudo: a password is required\n",
      "sudo: a terminal is required to read the password\n",
      "Sorry, user swamp-worker is not allowed to execute '/usr/bin/systemctl start web' as root on web-01.\n",
      // sudo-rs (Ubuntu 25.10 and later): no rule, and a rule without NOPASSWD.
      "sudo: I'm sorry swamp-worker. I'm afraid I can't do that\n",
      "sudo: interactive authentication is required\n",
    ]
  ) {
    const err = await assertRejects(
      () =>
        runAsRoot(
          runner({
            "sudo -n -- /usr/bin/systemctl start -- web": {
              code: 1,
              stdout: "",
              stderr,
            },
          }),
          { uid: 1001, user: "swamp-worker" },
          "systemctl",
          ["start", "--", "web"],
          1000,
        ),
      PrivilegeError,
    );
    assertEquals(
      err.sudoersLine,
      "swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl",
    );
  }
});

Deno.test("other failures of an escalated command are returned, not reclassified", async () => {
  const r = await runAsRoot(
    runner({
      "sudo -n -- /usr/bin/systemctl start -- web": {
        code: 5,
        stdout: "",
        stderr: "Failed to start web.service: Unit web.service not found.\n",
      },
    }),
    { uid: 1001, user: "swamp-worker" },
    "systemctl",
    ["start", "--", "web"],
    1000,
  );
  assertEquals(r.code, 5);
});

Deno.test("binaries resolve from system directories only, never PATH", async () => {
  // A copy in a directory the worker controls is never found, so it can never
  // be named in sudoers advice.
  assertEquals(
    await trustedPath(runner({}), "rc-service", 1000),
    "/sbin/rc-service",
  );
  await assertRejects(
    () => trustedPath(runner({}), "nope", 1000),
    Error,
    "nope is not installed in /usr/local/sbin, /usr/local/bin, /usr/sbin, /usr/bin, /sbin, /bin",
  );
  await assertRejects(
    () => trustedPath(runner({}), "../x", 1000),
    Error,
    "not a command name",
  );
});

Deno.test("a writable or non-root binary in a system directory is refused", async () => {
  for (const meta of ["1001 755", "0 775", "0 757"]) {
    await assertRejects(
      () =>
        trustedPath(
          runner({}, [], { "/usr/local/bin/systemctl": meta }),
          "systemctl",
          1000,
        ),
      Error,
      "is not root-owned and unwritable by others",
    );
  }
});

Deno.test("a binary in a directory others may write is refused", async () => {
  await assertRejects(
    () =>
      trustedPath(
        runner({}, [], {
          "/usr/local/bin/systemctl": "0 755",
          "/usr/local/bin": "0 2775",
        }),
        "systemctl",
        1000,
      ),
    Error,
    "/usr/local/bin is not root-owned and unwritable by others",
  );
});

Deno.test("missing sudo is a classified error naming the rule", async () => {
  const run: Runner = (cmd, args) =>
    cmd === "sudo"
      ? Promise.reject(new Deno.errors.NotFound("sudo"))
      : runner({})(cmd, args, 1000);
  const err = await assertRejects(
    () =>
      runAsRoot(run, { uid: 1001, user: "w" }, "systemctl", [
        "start",
        "--",
        "x",
      ], 1000),
    PrivilegeError,
    "sudo is not installed",
  );
  assertEquals(err.sudoersLine, "w ALL=(root) NOPASSWD: /usr/bin/systemctl");
});

Deno.test("darwinNodeName prefers HostName, then LocalHostName.local, never gethostname", async () => {
  assertEquals(
    await darwinNodeName(
      runner({ "/usr/sbin/scutil --get HostName": ok("studio.example.com\n") }),
      1000,
    ),
    "studio.example.com",
  );
  assertEquals(
    await darwinNodeName(
      runner({
        "/usr/sbin/scutil --get HostName": {
          code: 1,
          stdout: "",
          stderr: "HostName: not set",
        },
        "/usr/sbin/scutil --get LocalHostName": ok("studio\n"),
      }),
      1000,
    ),
    "studio.local",
  );
  await assertRejects(
    () =>
      darwinNodeName(
        runner({
          "/usr/sbin/scutil --get HostName": {
            code: 1,
            stdout: "",
            stderr: "",
          },
          "/usr/sbin/scutil --get LocalHostName": {
            code: 1,
            stdout: "",
            stderr: "no key",
          },
        }),
        1000,
      ),
    Error,
    "cannot determine this Mac's name",
  );
});

Deno.test("nodeName uses the kernel name on Linux and refuses an empty one", async () => {
  assertEquals(
    await nodeName("linux", () => "web-01", runner({}), 1000),
    "web-01",
  );
  await assertRejects(
    () => nodeName("linux", () => " ", runner({}), 1000),
    Error,
    "cannot determine",
  );
});

Deno.test("with output discarded, permission is checked before anything runs", async () => {
  const calls: string[] = [];
  const err = await assertRejects(
    () =>
      runAsRoot(
        runner({
          "sudo -n -l -- /usr/bin/systemctl start -- web": {
            code: 1,
            stdout: "",
            stderr: "sudo: a password is required\n",
          },
        }, calls),
        { uid: 1001, user: "w" },
        "systemctl",
        ["start", "--", "web"],
        1000,
        { output: "discard" },
      ),
    PrivilegeError,
  );
  assertEquals(calls, ["sudo -n -l -- /usr/bin/systemctl start -- web"]);
  assertEquals(
    err.exactLine,
    "w ALL=(root) NOPASSWD: /usr/bin/systemctl start -- web",
  );
});

Deno.test("sudoers escaping covers backslash, comma, colon, and equals", () => {
  assertEquals(
    sudoersEscape("Dpkg::Options::=--force-confdef,a\\b"),
    "Dpkg\\:\\:Options\\:\\:\\=--force-confdef\\,a\\\\b",
  );
});

Deno.test("a requiretty refusal says so and names the exemption", async () => {
  await assertRejects(
    () =>
      runAsRoot(
        runner({
          "sudo -n -l -- /usr/bin/systemctl start -- web": {
            code: 1,
            stdout: "",
            stderr: "sudo: sorry, you must have a tty to run sudo\n",
          },
        }),
        { uid: 1001, user: "w" },
        "systemctl",
        ["start", "--", "web"],
        1000,
        { output: "discard" },
      ),
    PrivilegeError,
    "Defaults:w !requiretty",
  );
});
