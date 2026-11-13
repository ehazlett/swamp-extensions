import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import { type CommandResult, CommandTimeout } from "../../_lib/command.ts";
import {
  InstalledSchema,
  model,
  type PackageHost,
  stillPending,
  UPDATES_SCHEMA,
  UpdatesSchema,
  UPGRADE_SCHEMA,
  UpgradeSchema,
} from "./packages.ts";
import CAPABILITIES from "./capabilities.json" with { type: "json" };
import {
  assertWellFormed,
  expandCapability,
} from "../../_lib/cap_gate_testing.ts";

const CAP_GATE = "/usr/local/libexec/cap-gate";
const expand = (argv: string[]) => expandCapability(CAPABILITIES, argv);

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const DIRS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];
const BINS = ["/usr/bin/apt-get", "/usr/bin/apt", "/usr/bin/dpkg-query"];

const UPGRADE_CMD =
  "apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Dpkg::Use-Pty=0 -o DPkg::Lock::Timeout=300 upgrade --with-new-pkgs";

/**
 * An apt host whose upgrade installs pending packages except those held
 * (which apt also keeps out of its simulation). Non-root workers escalate
 * through sudo, granted unless `noSudo`.
 */
function aptHost(opts: {
  uid?: number;
  noSudo?: boolean;
  held?: string[];
  failing?: string[];
  pending?: Record<string, [string, string]>;
  upgradeFails?: string;
  upgradeTimesOut?: boolean;
  refreshWarns?: boolean;
  listFailsAfterUpgrade?: boolean;
  hostname?: string;
  planFails?: boolean;
  /** Capabilities granted through cap-gate; absent means no cap-gate. */
  capGate?: string[];
} = {}) {
  const pending: Record<string, [string, string]> = {
    ...(opts.pending ?? {
      openssl: ["3.5.1-1", "3.5.4-1"],
      curl: ["8.14.1-2", "8.14.1-2+deb13u1"],
    }),
  };
  const held = opts.held ?? [];
  let upgraded = false;
  const calls: string[] = [];
  const list = () =>
    "Listing...\n" + Object.entries(pending).map(([n, [cur, avail]]) =>
      `${n}/stable-security ${avail} arm64 [upgradable from: ${cur}]`
    ).join("\n") + "\n";
  const simulate = () =>
    Object.entries(pending).filter(([n]) => !held.includes(n)).map((
      [n, [cur, avail]],
    ) =>
      `Inst ${n} [${cur}] (${avail} Debian-Security:13/stable-security [arm64])`
    )
      .join("\n") + "\n";
  const host: PackageHost = {
    os: "linux",
    hostname: () => opts.hostname ?? "web-01",
    now: () => new Date("2026-11-12T03:00:00Z"),
    run: (cmd, args) => {
      if (cmd === "stat") {
        const path = args.at(-1)!;
        return Promise.resolve(
          BINS.includes(path) || DIRS.includes(path) ||
            (opts.capGate !== undefined &&
              [CAP_GATE, "/usr/local/libexec"].includes(path))
            ? ok("0 755\n")
            : { code: 1, stdout: "", stderr: "No such file" },
        );
      }
      let key = [cmd, ...args].join(" ");
      calls.push(key);
      if (key === "id -u") return Promise.resolve(ok(`${opts.uid ?? 0}\n`));
      if (key === "id -un") {
        return Promise.resolve(ok(opts.uid ? "swamp-worker\n" : "root\n"));
      }
      if (key.startsWith("sudo -n -l -- ")) {
        return Promise.resolve(
          opts.noSudo
            ? { code: 1, stdout: "", stderr: "sudo: a password is required\n" }
            : ok(),
        );
      }
      if (key.startsWith("sudo -n -- ")) {
        // noSudo withholds the rules for package managers, not cap-gate's.
        if (opts.noSudo && !key.startsWith(`sudo -n -- ${CAP_GATE} `)) {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "sudo: a password is required\n",
          });
        }
        key = key.slice("sudo -n -- ".length);
        if (key === `${CAP_GATE} --list`) {
          return Promise.resolve(ok(JSON.stringify({
            capabilities: (opts.capGate ?? []).map((name) => ({ name })),
          })));
        }
        if (key.startsWith(`${CAP_GATE} `)) {
          key = expand(key.split(" ").slice(1)).join(" ");
        }
      }
      key = key.replace(/^\/usr\/bin\//, "");
      if (key === "apt list --upgradable") {
        if (upgraded && opts.listFailsAfterUpgrade) {
          return Promise.resolve({
            code: 100,
            stdout: "",
            stderr: "E: dpkg was interrupted",
          });
        }
        return Promise.resolve(ok(list()));
      }
      if (key === "apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs") {
        if (opts.planFails) {
          return Promise.resolve({
            code: 100,
            stdout: "",
            stderr: "E: Unmet dependencies. Try 'apt --fix-broken install'",
          });
        }
        return Promise.resolve(ok(simulate()));
      }
      if (key === "apt-get -q -o DPkg::Lock::Timeout=270 update") {
        return Promise.resolve(ok(
          opts.refreshWarns
            ? "W: Failed to fetch http://deb.debian.org/debian/dists/trixie/InRelease\n"
            : "Hit:1 http://deb.debian.org/debian trixie InRelease\n",
        ));
      }
      if (key === UPGRADE_CMD) {
        upgraded = true;
        if (opts.upgradeTimesOut) {
          return Promise.reject(
            new CommandTimeout(
              "sudo timed out after 3600000ms and was left running",
              true,
            ),
          );
        }
        for (const n of Object.keys(pending)) {
          if (!held.includes(n) && !(opts.failing ?? []).includes(n)) {
            delete pending[n];
          }
        }
        // Output is discarded for a transaction: nothing comes back.
        return Promise.resolve(
          opts.upgradeFails ? { code: 100, stdout: "", stderr: "" } : ok(),
        );
      }
      if (key.startsWith("dpkg-query")) {
        return Promise.resolve(
          ok("ii \tcurl\t8.14.1-2\tarm64\nhi \topenssl\t3.5.1-1\tarm64\n"),
        );
      }
      return Promise.reject(new Error(`unexpected command: ${key}`));
    },
  };
  return { host, calls, pending };
}

function ctx() {
  return createModelTestContext({
    globalArgs: model.globalArguments.parse({}),
    methodName: "check_updates",
  });
}

const exec = (
  m: keyof typeof model.methods,
  a: Record<string, unknown>,
  host: PackageHost,
  context: unknown,
) =>
  (model.methods[m].execute as (
    args: unknown,
    context: unknown,
  ) => Promise<{ dataHandles: { name: string }[] }>)(
    { ...model.methods[m].arguments.parse(a), _host: host },
    context,
  );

const lastUpgrade = (t: ReturnType<typeof ctx>) =>
  UpgradeSchema.parse(t.getWrittenResources().at(-1)!.data);

Deno.test("check_updates refreshes and records what is pending", async () => {
  const { host, calls } = aptHost();
  const t = ctx();
  await exec("check_updates", {}, host, t.context);
  const w = t.getWrittenResources();
  assertEquals([w[0].specName, w[0].name], ["updates", "web-01-updates"]);
  const r = UpdatesSchema.parse(w[0].data);
  assertEquals(r.schema, UPDATES_SCHEMA);
  assertEquals([r.manager, r.refreshed, r.count], ["apt", true, 2]);
  assertEquals(r.updates.map((u) => u.name), ["curl", "openssl"]);
  assertEquals(
    calls.includes("/usr/bin/apt-get -q -o DPkg::Lock::Timeout=270 update"),
    true,
  );
});

Deno.test("a refresh whose downloads failed is recorded as not refreshed", async () => {
  const { host } = aptHost({ refreshWarns: true });
  const t = ctx();
  await exec("check_updates", {}, host, t.context);
  const r = UpdatesSchema.parse(t.getWrittenResources()[0].data);
  assertEquals(r.refreshed, false);
  assertEquals(r.refreshError?.includes("Failed to fetch"), true);
});

Deno.test("check_updates without refresh reads the existing index", async () => {
  const { host, calls } = aptHost();
  const t = ctx();
  await exec("check_updates", { refresh: false }, host, t.context);
  assertEquals(
    UpdatesSchema.parse(t.getWrittenResources()[0].data).refreshed,
    false,
  );
  assertEquals(calls.some((c) => c.endsWith(" update")), false);
});

Deno.test("a refused refresh still surveys, marked not refreshed, with the rule to grant", async () => {
  const { host } = aptHost({ uid: 1001, noSudo: true });
  const t = ctx();
  await exec("check_updates", {}, host, t.context);
  const r = UpdatesSchema.parse(t.getWrittenResources()[0].data);
  assertEquals([r.refreshed, r.count], [false, 2]);
  assertEquals(
    r.refreshError,
    "not granted: capability packages.apt.refresh in /etc/cap-gate/policy.json (or, without cap-gate, sudoers swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get)",
  );
});

Deno.test("a host granting the capabilities refreshes and upgrades through cap-gate", async () => {
  const { host, calls, pending } = aptHost({
    uid: 1001,
    noSudo: true,
    capGate: ["packages.apt.refresh", "packages.apt.upgrade"],
  });
  const t = ctx();
  await exec("check_updates", {}, host, t.context);
  assertEquals(
    UpdatesSchema.parse(t.getWrittenResources()[0].data).refreshed,
    true,
  );
  await exec("upgrade", { confirm: true }, host, t.context);
  assertEquals(Object.keys(pending), []);
  assertEquals(calls.filter((c) => c.startsWith("sudo")), [
    `sudo -n -- ${CAP_GATE} --list`,
    `sudo -n -- ${CAP_GATE} packages.apt.refresh lockWait=270`,
    // upgrade refreshes first.
    `sudo -n -- ${CAP_GATE} --list`,
    `sudo -n -- ${CAP_GATE} packages.apt.refresh lockWait=270`,
    `sudo -n -- ${CAP_GATE} --list`,
    `sudo -n -- ${CAP_GATE} packages.apt.upgrade lockWait=300`,
  ]);
});

Deno.test("a host granting only the refresh names the upgrade capability", async () => {
  const { host } = aptHost({
    uid: 1001,
    noSudo: true,
    capGate: ["packages.apt.refresh"],
  });
  const t = ctx();
  await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
    "capability packages.apt.upgrade is not granted",
  );
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("every capability this package defines is one cap-gate accepts", () => {
  assertWellFormed(CAPABILITIES);
});

Deno.test("list_installed records every installed package, held ones included", async () => {
  const { host } = aptHost();
  const t = ctx();
  await exec("list_installed", {}, host, t.context);
  const w = t.getWrittenResources()[0];
  assertEquals(w.name, "web-01-installed");
  assertEquals(InstalledSchema.parse(w.data).packages.map((p) => p.name), [
    "curl",
    "openssl",
  ]);
});

Deno.test("upgrade without confirm simulates and installs nothing", async () => {
  const { host, calls, pending } = aptHost();
  const t = ctx();
  await exec("upgrade", {}, host, t.context);
  const r = lastUpgrade(t);
  assertEquals(r.schema, UPGRADE_SCHEMA);
  assertEquals([r.applied, r.requested, r.remaining], [false, [
    "curl",
    "openssl",
  ], []]);
  assertEquals(
    calls.some((c) =>
      c.endsWith("upgrade --with-new-pkgs") && !c.includes(" -s ")
    ),
    false,
  );
  assertEquals(Object.keys(pending).length, 2);
});

Deno.test("held packages are deferred, not counted as an upgrade's failures", async () => {
  const { host } = aptHost({ held: ["openssl"] });
  const t = ctx();
  await exec("upgrade", { confirm: true }, host, t.context);
  const r = lastUpgrade(t);
  assertEquals(r.requested, ["curl"]);
  assertEquals(r.deferred.map((u) => u.name), ["openssl"]);
  assertEquals(r.remaining, []);
});

Deno.test("a package the upgrade could not install is remaining", async () => {
  const { host } = aptHost({ failing: ["curl"] });
  const t = ctx();
  await exec("upgrade", { confirm: true }, host, t.context);
  assertEquals(lastUpgrade(t).remaining.map((u) => u.name), ["curl"]);
  assertEquals(t.getLogsByLevel("warning").length, 1);
});

Deno.test("an upgrade with nothing to install records a clean apply without running", async () => {
  const { host, calls } = aptHost({ pending: {} });
  const t = ctx();
  await exec("upgrade", { confirm: true }, host, t.context);
  assertEquals([lastUpgrade(t).applied, lastUpgrade(t).requested], [true, []]);
  assertEquals(calls.some((c) => c.endsWith(UPGRADE_CMD)), false);
});

Deno.test("a failed upgrade records what it left, then fails", async () => {
  const { host } = aptHost({
    failing: ["curl"],
    upgradeFails: "E: dpkg was interrupted\n",
  });
  const t = ctx();
  await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
    "upgrade on web-01 failed with 1 of 2 update(s) not installed",
  );
  const r = lastUpgrade(t);
  assertEquals(r.remaining.map((u) => u.name), ["curl"]);
  assertEquals(r.error?.includes("/var/log/apt/term.log"), true);
});

Deno.test("a timed-out upgrade is recorded as possibly still running", async () => {
  const { host } = aptHost({ upgradeTimesOut: true });
  const t = ctx();
  await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
    "may still be running as root",
  );
  const r = lastUpgrade(t);
  assertEquals(r.stillRunning, true);
});

Deno.test("an upgrade whose aftermath cannot be read assumes nothing was installed", async () => {
  const { host } = aptHost({ listFailsAfterUpgrade: true });
  const t = ctx();
  await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
    "could not read what remains",
  );
  assertEquals(lastUpgrade(t).remaining.length, 2);
});

Deno.test("an upgrade without privilege fails with the rule and records nothing", async () => {
  const { host } = aptHost({ uid: 1001, noSudo: true });
  const t = ctx();
  const err = await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
    "swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get",
  );
  // The preferred remedy is the narrow capability, not the whole binary.
  assertEquals(err.message.includes("capability packages.apt.upgrade"), true);
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("a sanitized host name is warned about", async () => {
  const { host } = aptHost({ hostname: "web 01" });
  const t = ctx();
  await exec("check_updates", { refresh: false }, host, t.context);
  assertEquals(t.getWrittenResources()[0].name, "web-01-updates");
  assertEquals(t.getLogsByLevel("warning").length, 1);
});

Deno.test("stillPending matches by name, architecture, and kind", () => {
  const u = (name: string, arch?: string, kind?: "formula" | "cask") => ({
    name,
    ...(arch ? { arch } : {}),
    ...(kind ? { kind } : {}),
    currentVersion: "1",
    availableVersion: "2",
  });
  assertEquals(
    stillPending(
      [u("libc6", "arm64"), u("libc6", "i386"), u("codex", undefined, "cask")],
      [u("libc6", "i386"), u("codex", undefined, "formula")],
    ),
    [u("libc6", "i386")],
  );
});

Deno.test("timeouts are bounded", () => {
  assertEquals(
    model.globalArguments.safeParse({ upgradeTimeoutMs: 10 }).success,
    false,
  );
  assertEquals(model.globalArguments.parse({}).upgradeTimeoutMs, 3_600_000);
});

Deno.test("an upgrade that cannot be planned is recorded with why, then fails", async () => {
  for (const confirm of [false, true]) {
    const { host, calls } = aptHost({ planFails: true });
    const t = ctx();
    await assertRejects(
      () => exec("upgrade", { confirm }, host, t.context),
      Error,
      "could not plan the upgrade",
    );
    const r = lastUpgrade(t);
    assertEquals([
      r.applied,
      r.pending.length,
      r.error?.includes("Unmet dependencies"),
    ], [false, 2, true]);
    assertEquals(calls.some((c) => c.endsWith(UPGRADE_CMD)), false);
  }
});

Deno.test("a timed-out upgrade does not wait on the lock to read what remains", async () => {
  const { host, calls } = aptHost({ upgradeTimesOut: true });
  const t = ctx();
  await assertRejects(
    () => exec("upgrade", { confirm: true }, host, t.context),
    Error,
  );
  const i = calls.findIndex((c) => c.endsWith(UPGRADE_CMD));
  assertEquals(calls.slice(i + 1).some((c) => c.includes("apt list")), false);
  assertEquals(lastUpgrade(t).remaining.length, 2);
});
