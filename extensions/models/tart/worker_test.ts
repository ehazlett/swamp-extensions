import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult } from "../_lib/command.ts";
import type { Tart } from "./_lib/tart.ts";
import { fakeMac, type FakeOptions, MACOS } from "./_lib/fake_testing.ts";
import {
  connectArgs,
  enrollment,
  GROUPS_FILE,
  GUEST_LABEL,
  guestPlist,
  guestShell,
  guestUnit,
  idOf,
  LEGACY_GUEST_LABEL,
  lookupUser,
  NO_HOME,
  parseConnect,
  sdQuote,
  sdUnquote,
  USER_MARK,
  workerPaths,
} from "./_lib/worker.ts";
import {
  type GlobalArgs,
  guestLabels,
  model,
  type WorkerRecord,
  WorkerSchema,
  type WorkersRecord,
  WorkersSchema,
} from "./vm.ts";

const IMAGE = "ghcr.io/cirruslabs/macos-sequoia-base:latest";
const VERSION = "20261112.171308.0-sha.1bffe9bc";
const URL = "wss://swamp.example.com/workers/";
const TOKEN = "build-01.s3cr3t-enrollment";
const SERVER = "proxy.s3cr3t-server";
const TOKEN_A = "vmac-worker.s3cr3t-a";
const TOKEN_B = "swamp-ext-worker.s3cr3t-b";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const no = (code = 1, stderr = ""): CommandResult => ({
  code,
  stdout: "",
  stderr,
});

type FakeUser = {
  uid: number;
  home: string;
  marked: boolean;
  /** A record cut off part way: without its uid, or without its home. */
  partial?: "no-uid" | "no-home";
  /** Known only to a directory service, not the local node. */
  directory?: boolean;
  /** Its home is gone (or cannot be entered). */
  homeGone?: boolean;
};
type FakeFile = { text: string; owner: string; group?: string };
type FakeService = { running: boolean; starts: number; domain: string };

/**
 * A guest that keeps users, files (with their owners), and launchd or systemd
 * services, and answers the worker's scripts against them. A script run as
 * one user that touches another user's home is refused, as a 700 home would
 * refuse it, so a path that skips the user's shell fails a test. A started
 * service's log says `outcome(id)`.
 */
function guest(
  outcome: string | ((id: string) => string) = 'Enrolled as "build-01"',
  os: "darwin" | "linux" = "darwin",
) {
  const say = typeof outcome === "string" ? () => outcome : outcome;
  const agentHome = os === "darwin" ? "/Users/admin" : "/home/admin";
  const users = new Map<string, FakeUser>([
    ["admin", {
      uid: os === "darwin" ? 501 : 1000,
      home: agentHome,
      marked: false,
    }],
  ]);
  /**
   * Groups by name. On macOS the value is whether the group carries this
   * extension's mark; on Linux it is unused, and `listed` decides.
   */
  const groups = new Map<string, boolean>([["admin", false]]);
  /** The Linux group list, as the scripts keep it. */
  const listed = new Set<string>();
  const files = new Map<string, FakeFile>();
  const installed = new Set<string>();
  const services = new Map<string, FakeService>();
  const scripts: string[] = [];
  const argvs: string[][] = [];
  const st = {
    uidMark: 0,
    creates: 0,
    removes: 0,
    killed: [] as number[],
    agentHomeOpen: true,
    createdWith: [] as number[],
    createScripts: [] as string[],
    groupsRemoved: [] as string[],
    /** The next useradd fails (after its own rollback). */
    failUseradd: false,
    /** The next groupdel fails. */
    failGroupdel: false,
    /** Linux userdel takes the user's group itself (USERGROUPS_ENAB). */
    userdelTakesGroup: false,
  };
  // The list rewrite as the scripts write it: every listed name whose group
  // is still there stays, and nothing else.
  const REWRITE =
    'while read -r n || [ -n "$n" ]; do [ -n "$n" ] || continue; getent group "$n" >/dev/null; [ $? -eq 2 ] || echo "$n"; done 2>/dev/null < "$l"';
  const rewrites = (script: string) => script.split(REWRITE).length - 1;
  const rewrite = () => {
    for (const n of [...listed]) if (!groups.has(n)) listed.delete(n);
  };
  const ours = (name: string) =>
    os === "linux" ? listed.has(name) : groups.get(name) === true;

  const ownerOf = (path: string): string | null => {
    for (const [name, u] of users) {
      if (path === u.home || path.startsWith(`${u.home}/`)) return name;
    }
    return null;
  };
  const denied = (caller: string, path: string) => {
    const o = ownerOf(path);
    return o !== null && o !== caller;
  };
  const svc = (name: string) => {
    let s = services.get(name);
    if (!s) {
      s = { running: false, starts: 0, domain: "" };
      services.set(name, s);
    }
    return s;
  };
  const logOf = (name: string): string | null => {
    for (const [path, f] of files) {
      if (os === "darwin" && path.endsWith(`/${name}.plist`)) {
        return /<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/
          .exec(f.text)?.[1] ?? null;
      }
      if (os === "linux" && path === `/etc/systemd/system/${name}`) {
        return /^StandardOutput=append:(.*)$/m.exec(f.text)?.[1] ?? null;
      }
    }
    return null;
  };
  const start = (name: string, domain: string) => {
    const s = svc(name);
    s.running = true;
    s.starts++;
    s.domain = domain;
    const log = logOf(name);
    if (log) {
      const f = files.get(log);
      files.set(log, {
        text: `Connecting...\n${say(idOf(name) ?? "?")}\n`,
        owner: f?.owner ?? "root",
      });
    }
  };

  const handle = (argv: string[], stdin?: string): CommandResult => {
    argvs.push(argv);
    if (argv[0] === "true") return ok();
    let caller = "admin";
    if (argv[0] === "sudo") {
      assertEquals(argv.slice(0, 3), ["sudo", "-n", "-u"]);
      caller = argv[3];
      if (!users.has(caller)) return no(1, `sudo: unknown user ${caller}`);
      argv = argv.slice(5);
    }
    if (argv[0] !== "/bin/sh") return ok();
    let [, , script, , ...a] = argv;
    if (caller !== "admin") {
      // tart exec starts in the agent's home: a user's script must leave it
      // for the user's own, or a closed agent home fails it as the guest did.
      const cd = `cd '${users.get(caller)!.home}' || exit 111\n`;
      if (!script.startsWith(cd)) {
        if (!st.agentHomeOpen) {
          return no(
            1,
            "shell-init: error retrieving current directory: getcwd: cannot access parent directories: Permission denied",
          );
        }
      } else {
        if (users.get(caller)!.homeGone) {
          return no(111, `sh: cd: ${users.get(caller)!.home}: No such file`);
        }
        script = script.slice(cd.length);
      }
    }
    scripts.push(script);
    const deny = (p: string) =>
      denied(caller, p) ? no(1, `${p}: Permission denied`) : null;
    const me = users.get(caller)!;

    if (script.startsWith('printf "%s')) {
      return ok(`${me.home}\n${me.uid}\n${caller}\n`);
    }
    if (script.startsWith("# tart: user lookup")) {
      assertEquals(a[1], USER_MARK);
      const max = Math.max(
        st.uidMark,
        ...[...users.values()].map((x) => x.uid).filter((x) => x < 60000),
      );
      const u = users.get(a[0]);
      if (os === "linux") assertEquals(a[3], GROUPS_FILE);
      const g = !groups.has(a[0]) ? "none" : ours(a[0]) ? "ours" : "other";
      if (!u) return ok(`absent 0 ${g} - ${max} - 0\n`);
      if (u.directory && os === "darwin") {
        return ok(`directory 0 ${g} - ${max} - 0\n`);
      }
      const state = u.partial ? "partial" : "exists";
      const uid = u.partial === "no-uid" ? "-" : String(u.uid);
      const home = u.partial === "no-home" || u.partial === "no-uid"
        ? "-"
        : u.home;
      return ok(
        `${state} ${u.marked ? 1 : 0} ${g} ${uid} ${max} ${home} ${
          u.directory ? 1 : 0
        }\n`,
      );
    }
    if (script.startsWith("# tart: user create")) {
      const [u, id] = a;
      st.createdWith.push(Number(id));
      st.createScripts.push(script);
      if (os === "linux") {
        assertEquals(a[4], GROUPS_FILE);
        if (rewrites(script) >= 1) rewrite();
        if (script.includes('echo "$u" | sudo -n tee -a "$l"')) listed.add(u);
        if (st.failUseradd) {
          // useradd rolls back: a group it made is gone, one it was given stays.
          st.failUseradd = false;
          // The rewrite in the failure branch, before its exit.
          const branch =
            /then\n\s*#[^\n]*\n\s*\{ while read[^\n]*\n\s*exit 3\nfi/;
          if (branch.test(script)) rewrite();
          return no(3, "useradd: cannot lock /etc/passwd");
        }
      }
      users.set(u, {
        uid: Number(id),
        home: os === "darwin" ? `/Users/${u}` : `/home/${u}`,
        marked: true,
      });
      groups.set(u, true);
      st.uidMark = Number(id);
      st.creates++;
      return ok();
    }
    if (script.startsWith("# tart: user home")) return ok();
    if (
      script === 'sudo -n dscl . -delete "/Groups/$1"' ||
      script.startsWith("# tart: group remove")
    ) {
      if (os === "linux") assertEquals(a[1], GROUPS_FILE);
      if (st.failGroupdel) {
        st.failGroupdel = false;
        return no(3, "groupdel: cannot lock /etc/group");
      }
      groups.delete(a[0]);
      st.groupsRemoved.push(a[0]);
      if (rewrites(script) >= 1) rewrite();
      return ok();
    }
    if (script.includes('chmod go-rwx "$HOME"')) {
      assertEquals(caller, "admin");
      const was = st.agentHomeOpen;
      st.agentHomeOpen = false;
      return ok(was ? "changed\n" : "same\n");
    }
    if (script.startsWith("# tart: user remove")) {
      const [u, uid, , h] = a;
      st.killed.push(Number(uid));
      users.delete(u);
      for (const p of [...files.keys()]) {
        if (p.startsWith(`${h}/`)) files.delete(p);
      }
      st.removes++;
      if (os === "darwin") {
        if (groups.get(u)) groups.delete(u);
        return ok();
      }
      assertEquals(a[4], GROUPS_FILE);
      if (st.userdelTakesGroup) groups.delete(u);
      const listedGroupdel =
        'if getent group "$u" >/dev/null && grep -qxF "$u" "$l" 2>/dev/null; then';
      if (groups.has(u) && script.includes(listedGroupdel) && listed.has(u)) {
        if (st.failGroupdel) {
          st.failGroupdel = false;
          return no(4, "groupdel: cannot lock /etc/group");
        }
        groups.delete(u);
        st.groupsRemoved.push(u);
      }
      if (rewrites(script) >= 1) rewrite();
      return ok();
    }
    if (script.startsWith('[ -x "$1" ]')) {
      return deny(a[0]) ??
        (installed.has(a[0]) ? ok(`swamp ${VERSION}\n`) : no());
    }
    if (script.includes("curl -fsSL")) {
      assertEquals(a.slice(1), [VERSION, "https://swamp-club.com/install.sh"]);
      const d = deny(a[0]);
      if (d) return d;
      installed.add(`${a[0]}/swamp`);
      return ok();
    }
    if (script === '"$1" --version') return ok(`swamp ${VERSION}\n`);
    if (script.startsWith("umask 077")) {
      const d = deny(a[0]);
      if (d) return d;
      const same = files.get(a[0])?.text === stdin;
      files.set(a[0], { text: stdin!, owner: caller });
      return ok(same ? "same\n" : "changed\n");
    }
    if (script.startsWith("t=$(mktemp)")) {
      const same = files.get(a[0])?.text === stdin;
      files.set(a[0], { text: stdin!, owner: "root", group: a[1] });
      return ok(same ? "same\n" : "changed\n");
    }
    if (script.startsWith("# tart: worker scan")) {
      // The patterns are the script's own `for f in` list, so the tests see
      // exactly the files a real guest's shell would.
      const list = /^for f in (.+); do$/m.exec(script)![1].split(" ");
      const pats = list.map((g) =>
        new RegExp(
          `^${
            g.replace('"$1"', a[0]).replace(/[.+?^${}()|[\]\\]/g, "\\$&")
              .replace(/\*/g, ".*")
          }$`,
        )
      );
      let out = "";
      for (const [p, f] of [...files].sort(([x], [y]) => x.localeCompare(y))) {
        if (pats.some((r) => r.test(p))) out += `\n@@file ${p}\n${f.text}`;
      }
      return ok(out);
    }
    if (script.startsWith("sudo -n systemctl daemon-reload")) return ok();
    if (
      script.includes('launchctl print "system/$1"') ||
      script.includes('launchctl print "$d/$1"') ||
      script.startsWith("systemctl is-active")
    ) {
      return services.get(a[0])?.running ? ok() : no(113);
    }
    if (script.startsWith('mkdir -p "$(dirname "$1")" && : > "$1"')) {
      const d = deny(a[0]);
      if (d) return d;
      files.set(a[0], { text: "", owner: caller });
      return ok();
    }
    if (script.includes("launchctl bootstrap system")) {
      start(a[0], "system");
      return ok();
    }
    if (script.includes('launchctl bootstrap "$d"')) {
      start(a[0], "gui");
      return ok();
    }
    if (script.startsWith("sudo -n systemctl restart")) {
      start(a[0], "system");
      return ok();
    }
    if (script.startsWith("tail -c")) {
      return deny(a[0]) ?? ok(files.get(a[0])?.text ?? "");
    }
    if (script.startsWith('sudo -n launchctl bootout "system/$1"')) {
      svc(a[0]).running = false;
      return ok();
    }
    if (script.startsWith('for d in "gui/$2"')) {
      svc(a[0]).running = false;
      return ok();
    }
    if (script.startsWith("sudo -n systemctl stop")) {
      svc(a[0]).running = false;
      return ok();
    }
    if (script.startsWith("gone=1; for f in")) {
      let was = false;
      for (const p of a) {
        const d = deny(p);
        if (d) return d;
        was = files.delete(p) || was;
      }
      return ok(was ? "0\n" : "1\n");
    }
    if (script.startsWith('gone=1; [ -e "$1" ]')) {
      const d = deny(a[0]);
      if (d) return d;
      let was = false;
      for (const p of [...files.keys()]) {
        if (p.startsWith(`${a[0]}/`)) was = files.delete(p) || true;
      }
      return ok(was ? "0\n" : "1\n");
    }
    if (script.startsWith("gone=1")) {
      // linux [unit, path]; daemon [label, plist]; agent [plist, uid, label]
      const [name, path] = script.includes("for d in") ? [a[2], a[0]] : [
        a[0],
        a[1],
      ];
      const s = services.get(name);
      const was = (s?.running ?? false) || files.has(path);
      if (s) s.running = false;
      files.delete(path);
      return ok(was ? "0\n" : "1\n");
    }
    return no(127, `unexpected script ${script}`);
  };
  return {
    files,
    users,
    groups,
    listed,
    services,
    installed,
    scripts,
    argvs,
    st,
    svc,
    handle,
  };
}

type Ctx = ReturnType<typeof ctx>;
function ctx(args: Record<string, unknown> = {}) {
  const workers: WorkerRecord[] = [];
  const lists: WorkersRecord[] = [];
  const instances: string[] = [];
  const info: string[] = [];
  const warnings: string[] = [];
  return {
    warnings,
    workers,
    lists,
    instances,
    info,
    context: {
      globalArgs: model.globalArguments.parse({
        image: IMAGE,
        worker: "mac-mini",
        ...args,
      }) as GlobalArgs,
      definition: { name: "build-01" },
      logger: {
        info: (m: string) => void info.push(m),
        warning: (m: string) => void warnings.push(m),
      },
      writeResource: (
        spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        if (spec === "worker") {
          workers.push(WorkerSchema.parse(data));
          instances.push(inst);
        }
        if (spec === "workers") lists.push(WorkersSchema.parse(data));
        return Promise.resolve({ name: inst });
      },
    },
  };
}

type Method = keyof typeof model.methods;
function run(
  m: Method,
  a: Record<string, unknown>,
  mac: ReturnType<typeof fakeMac>,
  c: Ctx,
) {
  return (model.methods[m].execute as (
    a: unknown,
    c: unknown,
  ) => Promise<unknown>)(
    { ...model.methods[m].arguments.parse(a), _host: mac.host },
    c.context,
  );
}

async function runningVm(g: ReturnType<typeof guest>, opts: FakeOptions = {}) {
  const mac = fakeMac({ guest: g.handle, ...opts });
  const c = ctx();
  // The fake names VMs after the behavior.
  await run("create", {}, mac, c);
  await run("start", {}, mac, c);
  return mac;
}

const LINUX = { images: { [IMAGE]: { ...MACOS, os: "linux" as const } } };

const CONNECT = {
  url: URL,
  token: TOKEN,
  serverToken: SERVER,
  swampVersion: VERSION,
  labels: { pool: "ios" },
};

const names = (id: string) =>
  `Enrolled as "${
    ({
      vmac: "vmac-worker",
      "swamp-extensions": "swamp-ext-worker",
    } as Record<string, string>)[id] ?? "build-01"
  }"`;
const A = {
  id: "vmac",
  user: "vmac",
  url: URL,
  token: TOKEN_A,
  swampVersion: VERSION,
};
const B = {
  id: "swamp-extensions",
  user: "swamp-ext",
  url: URL,
  token: TOKEN_B,
  swampVersion: VERSION,
};
const LA = "dev.ehazlett.tart.guest-worker.vmac";
const LB = "dev.ehazlett.tart.guest-worker.swamp-extensions";

// --- The default worker: today's behavior, unchanged -------------------------

Deno.test("connectWorker installs swamp and runs an enrolled worker in a macOS guest", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  const p = workerPaths("/Users/admin");
  assertEquals(g.files.get(p.token)?.text, TOKEN);
  assertEquals(g.files.get(p.serverToken)?.text, SERVER);
  const plist = g.files.get(p.plist)!.text;
  assertStringIncludes(plist, "<string>--server-token-file</string>");
  assertStringIncludes(plist, "<string>tart-host=mac-mini</string>");
  assertStringIncludes(plist, "<string>pool=ios</string>");
  assert(!plist.includes("UserName"));
  const w = c.workers[0];
  assertEquals(
    [w.connected, w.name, w.tokenName, w.os, w.service.kind, w.swampInstalled],
    [true, "build-01", "build-01", "darwin", "launchd", true],
  );
  assertEquals([w.id, w.guestUser, w.service.name, c.instances[0]], [
    "",
    "admin",
    GUEST_LABEL,
    "worker",
  ]);
  assertEquals(w.labels, {
    tart: "guest",
    os: "macos",
    "tart-host": "mac-mini",
    "tart-vm": "build-01",
    pool: "ios",
  });
  assertEquals(g.svc(GUEST_LABEL).domain, "gui");
});

Deno.test("the default worker's plist and unit are byte for byte what they were", async () => {
  const golden = JSON.parse(
    await Deno.readTextFile(
      new globalThis.URL("./testdata/default-worker.json", import.meta.url),
    ),
  );
  const w = {
    url: "wss://swamp.example.com/workers/",
    labels: { tart: "guest", "tart-vm": "build-01" },
    serverToken: true,
  };
  assertEquals(
    guestPlist({ home: "/Users/admin", uid: 501, user: "admin" }, w),
    golden.plist,
  );
  assertEquals(
    guestUnit({ home: "/home/admin", uid: 1000, user: "admin" }, w),
    golden.unit,
  );
});

Deno.test("tokens reach the guest on standard input, never as arguments or in records", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", { ...A, serverToken: SERVER }, mac, c);
  await run("connectWorker", B, mac, c);
  await run("listWorkers", {}, mac, c);
  for (
    const secret of [
      "s3cr3t-enrollment",
      "s3cr3t-server",
      "s3cr3t-a",
      "s3cr3t-b",
    ]
  ) {
    assert(!mac.calls.some((x) => x.includes(secret)), "in an argument");
    assert(!g.argvs.some((x) => x.join(" ").includes(secret)), "in argv");
    assert(!JSON.stringify(c.workers).includes(secret), "in a record");
    assert(!JSON.stringify(c.lists).includes(secret), "in the list");
  }
});

Deno.test("token arguments are marked sensitive", () => {
  const shape = model.methods.connectWorker.arguments.shape;
  for (const k of ["token", "serverToken"] as const) {
    const meta = (shape[k] as { meta(): unknown }).meta() as
      | { sensitive?: boolean }
      | undefined;
    assertEquals(meta?.sensitive, true, k);
  }
});

Deno.test("connectWorker again with nothing changed leaves the worker running", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", CONNECT, mac, c);
  assertEquals(
    [
      g.svc(GUEST_LABEL).starts,
      c.workers[1].changed,
      c.workers[1].swampInstalled,
    ],
    [1, false, false],
  );
  await run("connectWorker", { ...CONNECT, labels: { pool: "mac" } }, mac, c);
  assertEquals([g.svc(GUEST_LABEL).starts, c.workers[2].changed], [2, true]);
});

Deno.test("a Linux guest's worker is a systemd unit run as the agent's user", async () => {
  const g = guest(undefined, "linux");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run(
    "connectWorker",
    { url: URL, token: TOKEN, swampVersion: VERSION },
    mac,
    c,
  );
  const unit = g.files.get("/etc/systemd/system/swamp-worker.service")!;
  assertStringIncludes(unit.text, "User=admin\n");
  assertStringIncludes(unit.text, '"--label" "os=linux"');
  assert(!unit.text.includes("--server-token-file"));
  assertEquals(unit.group, "root");
  assertEquals([c.workers[0].service.kind, c.workers[0].labels.os], [
    "systemd",
    "linux",
  ]);
});

Deno.test("a refused token fails at once, saying why, and stops the service", async () => {
  const g = guest(
    "Worker stopped: Enrollment token 'build-01': enrollment allowance exhausted",
  );
  const mac = await runningVm(g);
  const t0 = mac.host.now().getTime();
  await assertRejects(
    () => run("connectWorker", CONNECT, mac, ctx()),
    Error,
    "worker stopped: Enrollment token 'build-01': enrollment allowance exhausted",
  );
  assert(mac.host.now().getTime() - t0 < 10_000);
  assertEquals(g.svc(GUEST_LABEL).running, false);
});

Deno.test("disconnectWorker needs confirm, then removes the worker", async () => {
  const g = guest();
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await assertRejects(
    () => run("disconnectWorker", {}, mac, c),
    Error,
    "confirm: true",
  );
  await run("disconnectWorker", { confirm: true }, mac, c);
  assertEquals([c.workers[1].connected, c.workers[1].changed], [false, true]);
  assertEquals(c.instances[1], "worker");
  assert(!g.files.has(workerPaths("/Users/admin").token));
  assert(c.info.some((m) => m.includes("revoke its token")));
  await run("disconnectWorker", { confirm: true }, mac, c);
  assertEquals(c.workers[2].changed, false);
});

Deno.test("connectWorker refuses bad URLs and tokens before touching the guest", () => {
  const args = model.methods.connectWorker.arguments;
  assert(!args.safeParse({ url: "https://x/", token: TOKEN }).success);
  assert(!args.safeParse({ url: URL, token: "no-secret" }).success);
  assert(!args.safeParse({ url: `${URL}" --evil`, token: TOKEN }).success);
  assert(
    !args.safeParse({ url: URL, token: TOKEN, labels: { "-x": "y" } }).success,
  );
});

Deno.test("guestLabels puts given labels over the defaults", () => {
  assertEquals(guestLabels("vm1", "linux", undefined, { os: "ubuntu" }), {
    tart: "guest",
    os: "ubuntu",
    "tart-vm": "vm1",
  });
  assertEquals(guestLabels("vm1", "darwin", undefined, {}, "vmac"), {
    tart: "guest",
    os: "macos",
    "tart-vm": "vm1",
    "tart-worker": "vmac",
  });
});

Deno.test("the worker's log tells enrolled from stopped, latest first", () => {
  assertEquals(enrollment('Enrolled as "a"\nWorker stopped: revoked\n'), {
    name: null,
    stopped: "revoked",
  });
  assertEquals(enrollment('Worker stopped: x\nEnrolled as "b"\n'), {
    name: "b",
    stopped: null,
  });
  assertEquals(enrollment("Connecting...\n"), { name: null, stopped: null });
});

Deno.test("systemd arguments are quoted; the plist is XML-escaped", () => {
  const u = { home: '/home/ad"min', uid: 1000, user: "admin" };
  const w = { url: URL, labels: { a: "b" }, serverToken: true };
  assertStringIncludes(guestUnit(u, w), '"/home/ad\\"min/.local/bin/swamp"');
  assertStringIncludes(
    guestPlist(u, w),
    "/home/ad&quot;min/.swamp-worker/token",
  );
  assertEquals(connectArgs(workerPaths("/h"), w).slice(0, 3), [
    "worker",
    "connect",
    URL,
  ]);
});

// --- Several workers, each its own user ---------------------------------------

Deno.test("two ids coexist, each its own user, daemon, files, record and label", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", B, mac, c);
  const pa = workerPaths("/Users/vmac", "vmac", true);
  const pb = workerPaths("/Users/swamp-ext", "swamp-extensions", true);
  assertEquals(pa.token, "/Users/vmac/.swamp-worker/vmac/token");
  assertEquals(pa.plist, `/Library/LaunchDaemons/${LA}.plist`);
  assertEquals(g.files.get(pa.token), { text: TOKEN_A, owner: "vmac" });
  assertEquals(g.files.get(pb.token), { text: TOKEN_B, owner: "swamp-ext" });
  assertEquals(g.files.get(pa.log)?.owner, "vmac");
  const plist = g.files.get(pa.plist)!;
  assertEquals([plist.owner, plist.group], ["root", "wheel"]);
  assertStringIncludes(
    plist.text,
    "<key>UserName</key>\n\t<string>vmac</string>",
  );
  assertStringIncludes(plist.text, "<string>tart-worker=vmac</string>");
  assert(g.installed.has("/Users/vmac/.local/bin/swamp"));
  assert(g.installed.has("/Users/swamp-ext/.local/bin/swamp"));
  assertEquals([g.svc(LA).domain, g.svc(LB).domain], ["system", "system"]);
  assertEquals(c.instances, ["worker-vmac", "worker-swamp-extensions"]);
  assertEquals(
    c.workers.map((
      w,
    ) => [w.id, w.guestUser, w.name, w.service.name, w.userCreated]),
    [
      ["vmac", "vmac", "vmac-worker", LA, true],
      ["swamp-extensions", "swamp-ext", "swamp-ext-worker", LB, true],
    ],
  );
  assertEquals(c.workers[1].labels["tart-worker"], "swamp-extensions");
});

Deno.test("re-running one id changes nothing; a new token restarts only that worker", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", B, mac, c);
  await run("connectWorker", A, mac, c);
  assertEquals([g.svc(LA).starts, g.svc(LB).starts, c.workers[2].changed], [
    1,
    1,
    false,
  ]);
  await run(
    "connectWorker",
    { ...A, token: "vmac-worker.s3cr3t-new" },
    mac,
    c,
  );
  assertEquals([g.svc(LA).starts, g.svc(LB).starts, c.workers[3].changed], [
    2,
    1,
    true,
  ]);
  assertEquals(
    g.files.get("/Users/swamp-ext/.swamp-worker/swamp-extensions/token")?.text,
    TOKEN_B,
  );
});

Deno.test("disconnecting one id leaves the other's service, files and record alone", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", B, mac, c);
  await run("disconnectWorker", { confirm: true, id: "vmac" }, mac, c);
  assertEquals(c.instances[2], "worker-vmac");
  assertEquals([c.workers[2].connected, c.workers[2].changed], [false, true]);
  assert(!g.files.has(`/Library/LaunchDaemons/${LA}.plist`));
  assert(!g.files.has("/Users/vmac/.swamp-worker/vmac/token"));
  assertEquals([g.svc(LA).running, g.svc(LB).running], [false, true]);
  assert(g.files.has(`/Library/LaunchDaemons/${LB}.plist`));
  assert(g.users.has("vmac"), "the user stays without removeUser");
});

Deno.test("a user is created once, marked, with its own group and a fresh uid", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", A, mac, c);
  assertEquals(g.st.creates, 1);
  assertEquals(g.users.get("vmac"), {
    uid: 601,
    home: "/Users/vmac",
    marked: true,
  });
  assertEquals(g.groups.get("vmac"), true);
  assertEquals(g.st.agentHomeOpen, false, "the agent's home is closed");
  assertEquals([c.workers[0].userCreated, c.workers[1].userCreated], [
    true,
    false,
  ]);
});

Deno.test("a removed user's uid is never given out again", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true },
    mac,
    c,
  );
  assertEquals([g.users.has("vmac"), g.st.killed], [false, [601]]);
  assertEquals(c.workers[1].userCreated, true);
  assert(![...g.files.keys()].some((p) => p.startsWith("/Users/vmac/")));
  await run("connectWorker", B, mac, c);
  assertEquals(g.users.get("swamp-ext")?.uid, 602);
});

Deno.test("a Linux guest's project worker is a unit with its own User=", async () => {
  const g = guest(names, "linux");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  const unit = g.files.get("/etc/systemd/system/swamp-worker-vmac.service")!;
  assertStringIncludes(unit.text, "User=vmac\n");
  assertStringIncludes(unit.text, "Description=swamp worker vmac in");
  assertStringIncludes(
    unit.text,
    "StandardOutput=append:/home/vmac/.swamp-worker/vmac/worker.log",
  );
  assertEquals(g.users.get("vmac")?.uid, 1001);
  assertEquals(
    g.files.get("/home/vmac/.swamp-worker/vmac/token")?.owner,
    "vmac",
  );
  assertEquals(c.workers[0].service.name, "swamp-worker-vmac.service");
  await run("listWorkers", {}, mac, c);
  assertEquals(
    c.lists[0].workers.map((w) => [w.id, w.user, w.running, w.enrolledAs]),
    [["vmac", "vmac", true, "vmac-worker"]],
  );
});

Deno.test("users and ids are validated before touching the guest", () => {
  const args = model.methods.connectWorker.arguments;
  const base = { url: URL, token: TOKEN };
  for (const user of ["root", "daemon", "nobody", "_www", "Bad", "a b"]) {
    assert(!args.safeParse({ ...base, id: "x", user }).success, user);
  }
  for (const id of ["token", "server-token", "cache", "Bad", "-x", "a.b"]) {
    assert(!args.safeParse({ ...base, id }).success, id);
  }
  assert(!args.safeParse({ ...base, user: "vmac" }).success, "user, no id");
  assert(args.safeParse({ ...base, id: "vmac", user: "vmac" }).success);
  assert(args.safeParse({ ...base, id: "vmac" }).success);
});

Deno.test("the agent's own user is refused unless allowed, and then runs as its LaunchAgent", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await assertRejects(
    () => run("connectWorker", { ...A, user: "admin" }, mac, c),
    Error,
    "allowAgentUser",
  );
  await run(
    "connectWorker",
    { ...A, user: "admin", allowAgentUser: true },
    mac,
    c,
  );
  assert(g.files.has(`/Users/admin/Library/LaunchAgents/${LA}.plist`));
  assertEquals([g.svc(LA).domain, c.workers[0].guestUser], ["gui", "admin"]);
  // An id without a user runs as the agent too.
  await run("connectWorker", { ...B, user: "" }, mac, c);
  assertEquals(c.workers[1].guestUser, "admin");
  assertEquals(g.st.creates, 0);
});

Deno.test("an existing system account is refused; an existing user is never removed", async () => {
  const g = guest(names);
  g.users.set("www", { uid: 70, home: "/Library/WebServer", marked: false });
  g.users.set("bob", { uid: 502, home: "/Users/bob", marked: false });
  const mac = await runningVm(g);
  const c = ctx();
  await assertRejects(
    () => run("connectWorker", { ...A, user: "www" }, mac, c),
    Error,
    "system account",
  );
  await run("connectWorker", { ...A, user: "bob" }, mac, c);
  assertEquals([g.st.creates, c.workers[0].guestUser], [0, "bob"]);
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "vmac", removeUser: true },
        mac,
        c,
      ),
    Error,
    "not created by this extension",
  );
  // Refused before anything changed.
  assertEquals(g.svc(LA).running, true);
  assert(g.users.has("bob"));
});

Deno.test("removeUser refuses a user another worker still runs as", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", { ...B, user: "vmac" }, mac, c);
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "vmac", removeUser: true },
        mac,
        c,
      ),
    Error,
    "also runs worker(s) swamp-extensions",
  );
  assertEquals(g.svc(LA).running, true);
});

Deno.test("removeUser after the service is gone needs the user named, then removes it", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("disconnectWorker", { confirm: true, id: "vmac" }, mac, c);
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "vmac", removeUser: true },
        mac,
        c,
      ),
    Error,
    "pass user",
  );
  // A leftover token of a worker whose service is gone goes too.
  g.files.set("/Users/vmac/.swamp-worker/vmac/token", {
    text: "x",
    owner: "vmac",
  });
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assertEquals(g.users.has("vmac"), false);
  assert(!g.files.has("/Users/vmac/.swamp-worker/vmac/token"));
  assertEquals([c.workers[2].changed, c.workers[2].userCreated], [true, true]);
});

Deno.test("changing an id's user moves its worker and leaves no old service", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run("connectWorker", { ...A, user: "vmac2" }, mac, c);
  assert(!g.files.has("/Users/vmac/.swamp-worker/vmac/token"));
  assertEquals(
    g.files.get("/Users/vmac2/.swamp-worker/vmac/token")?.owner,
    "vmac2",
  );
  const plist = g.files.get(`/Library/LaunchDaemons/${LA}.plist`)!.text;
  assertStringIncludes(plist, "<string>vmac2</string>");
  assertEquals(g.svc(LA).starts, 2);
});

Deno.test("listWorkers reports every worker, its user, url, labels and enrollment", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", A, mac, c);
  await run("connectWorker", B, mac, c);
  const before = g.scripts.length;
  await run("listWorkers", {}, mac, c);
  const l = c.lists[0];
  assertEquals(
    l.workers.map((
      w,
    ) => [w.id, w.user, w.service.name, w.running, w.enrolledAs]),
    [
      ["", "admin", GUEST_LABEL, true, "build-01"],
      ["swamp-extensions", "swamp-ext", LB, true, "swamp-ext-worker"],
      ["vmac", "vmac", LA, true, "vmac-worker"],
    ],
  );
  assertEquals(l.workers[2].url, URL);
  assertEquals(l.workers[2].labels["tart-worker"], "vmac");
  assertEquals([l.removed, l.skipped], [false, []]);
  assert(
    !g.scripts.slice(before).some((s) =>
      /bootstrap|bootout|rm -|dscl \. -create/.test(s)
    ),
    "listWorkers changes nothing",
  );
});

Deno.test("disconnectWorkers removes every worker in one call and skips what it did not write", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", A, mac, c);
  await run("connectWorker", B, mac, c);
  const odd = [
    "/Library/LaunchDaemons/dev.ehazlett.tart.guest-worker.Bad.plist",
    "/Library/LaunchDaemons/dev.ehazlett.tart.guest-worker.rooty.plist",
  ];
  g.files.set(odd[0], { text: "<plist/>", owner: "root" });
  g.files.set(odd[1], {
    text: "<key>UserName</key>\n\t<string>root</string>",
    owner: "root",
  });
  await assertRejects(
    () => run("disconnectWorkers", {}, mac, c),
    Error,
    "confirm: true",
  );
  await run("disconnectWorkers", { confirm: true }, mac, c);
  assertEquals(c.instances.slice(3), [
    "worker",
    "worker-swamp-extensions",
    "worker-vmac",
  ]);
  assert(c.workers.slice(3).every((w) => !w.connected && w.changed));
  assertEquals(
    [g.svc(GUEST_LABEL).running, g.svc(LA).running, g.svc(LB).running],
    [false, false, false],
  );
  assertEquals([c.lists[0].removed, c.lists[0].skipped], [true, odd]);
  for (const p of odd) assert(g.files.has(p), `left ${p} alone`);
  assert(g.users.has("vmac") && g.users.has("swamp-ext"), "users stay");
});

Deno.test("disconnectWorkers gives up on a VM with no agent quickly", async () => {
  const g = guest();
  const mac = await runningVm(g, { noAgent: true });
  const t0 = mac.host.now().getTime();
  await assertRejects(
    () => run("disconnectWorkers", { confirm: true }, mac, ctx()),
    Error,
    "did not answer within 30000ms",
  );
  assert(mac.host.now().getTime() - t0 < 60_000);
});

Deno.test("scanned names are parsed back the way they were written", () => {
  assertEquals(idOf(GUEST_LABEL), "");
  assertEquals(idOf(LA), "vmac");
  assertEquals(idOf("swamp-worker.service"), "");
  assertEquals(idOf("swamp-worker-vmac.service"), "vmac");
  assertEquals(idOf(LEGACY_GUEST_LABEL), "");
  assertEquals(idOf(`${LEGACY_GUEST_LABEL}.vmac`), "vmac");
  assertEquals(idOf("dev.ehazlett.tart.guest-worker.cache"), null);
  assertEquals(idOf("dev.ehazlett.tart.guest-worker.A"), null);
  assertEquals(idOf("com.ehazlett.tart.guest-worker.cache"), null);
  assertEquals(idOf("com.ehazlett.tart.guest-worker.A"), null);
  assertEquals(idOf("org.ehazlett.tart.guest-worker.a"), null);
  assertEquals(idOf("other.service"), null);
  const args = ["/b", "connect", 'w"$%\\x', "--label", "a=b=c"];
  assertEquals(sdUnquote(args.map(sdQuote).join(" ")), args);
  assertEquals(
    parseConnect(["worker", "connect", URL, "--label", "a=b", "--no-color"]),
    { url: URL, labels: { a: "b" } },
  );
});

Deno.test("a user cut off part way is finished, keeping its uid, or removed", async () => {
  const g = guest(names);
  // Group written, user record without its uid (the create stopped there).
  g.users.set("vmac", {
    uid: 0,
    home: "/Users/vmac",
    marked: true,
    partial: "no-uid",
  });
  g.groups.set("vmac", true);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  assertEquals([g.st.creates, g.users.get("vmac")?.partial], [1, undefined]);
  assertEquals(c.workers[0].connected, true);
  // A user with its uid but no home keeps that uid.
  g.users.set("swamp-ext", {
    uid: 640,
    home: "/Users/swamp-ext",
    marked: true,
    partial: "no-home",
  });
  await run("connectWorker", B, mac, c);
  assertEquals(g.st.createdWith.at(-1), 640);
  // A partial user is removable too.
  g.users.set("half", {
    uid: 0,
    home: "/Users/half",
    marked: true,
    partial: "no-uid",
  });
  await run(
    "disconnectWorker",
    { confirm: true, id: "gone", removeUser: true, user: "half" },
    mac,
    c,
  );
  assert(!g.users.has("half"));
});

Deno.test("an incomplete user or a group this extension did not make is refused", async () => {
  const g = guest(names);
  g.users.set("vmac", {
    uid: 0,
    home: "/Users/vmac",
    marked: false,
    partial: "no-uid",
  });
  g.groups.set("swamp-ext", false);
  const mac = await runningVm(g);
  await assertRejects(
    () => run("connectWorker", A, mac, ctx()),
    Error,
    "incomplete and was not created by this extension",
  );
  await assertRejects(
    () => run("connectWorker", B, mac, ctx()),
    Error,
    "guest group swamp-ext exists",
  );
});

Deno.test("removeUser refuses a moved home before changing anything", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  g.users.get("vmac")!.home = "/Users/elsewhere";
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "vmac", removeUser: true },
        mac,
        c,
      ),
    Error,
    "only a user with home /Users/vmac is removed",
  );
  assertEquals(g.svc(LA).running, true);
  assert(g.files.has(`/Library/LaunchDaemons/${LA}.plist`));
  assertEquals(c.workers.length, 1);
});

Deno.test("a LaunchDaemon for the original worker is never this extension's, so it is skipped", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  const odd = "/Library/LaunchDaemons/dev.ehazlett.tart.guest-worker.plist";
  g.users.set("vmac", { uid: 601, home: "/Users/vmac", marked: true });
  g.files.set(odd, {
    text: "<key>UserName</key>\n\t<string>vmac</string>",
    owner: "root",
  });
  await run("disconnectWorkers", { confirm: true }, mac, c);
  assertEquals(c.lists[0].skipped, [odd]);
  assert(g.files.has(odd));
});

Deno.test("an existing user this extension did not create is warned about", async () => {
  const g = guest(names);
  g.users.set("bob", { uid: 502, home: "/Users/bob", marked: false });
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", { ...A, user: "bob" }, mac, c);
  assert(c.warnings.some((m) => m.includes("only as isolated")));
});

Deno.test("a macOS user's uid and home are written last, so a cut-off create stays partial", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  await run("connectWorker", A, mac, ctx());
  const script = g.st.createScripts[0];
  const at = (k: string) => script.indexOf(`"${k}`);
  for (const k of ["Password *", "IsHidden 1", "UserShell", "RealName"]) {
    assert(at(k) >= 0 && at(k) < at("UniqueID $id"), `${k} before UniqueID`);
  }
  assert(at("UniqueID $id") < at("NFSHomeDirectory"), "the home is last");
});

Deno.test("a Linux group left by a cut-off removal is this extension's: reused, or removed", async () => {
  const g = guest(names, "linux");
  // The group and its line in the list, which is what makes it ours.
  g.groups.set("vmac", true);
  g.listed.add("vmac");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  assertStringIncludes(g.st.createScripts[0], 'g="-g $u"');
  assertEquals(c.workers[0].guestUser, "vmac");
  // Only the group left behind: removeUser takes it and unlists it, and
  // reports no user removed.
  g.users.delete("vmac");
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assertEquals(g.st.groupsRemoved, ["vmac"]);
  assertEquals([...g.listed], []);
  const down = c.workers.at(-1)!;
  assertEquals([down.changed, down.userCreated], [true, false]);
  assert(
    !c.info.some((l) => l.startsWith("Removed guest user")),
    "no user was removed",
  );
});

Deno.test("a Linux group's name leaves the list with its group, so a later group of that name is not ours", async () => {
  const g = guest(names, "linux");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  assertEquals([...g.listed], ["vmac"]);
  // userdel takes the group itself, as Ubuntu's does.
  g.st.userdelTakesGroup = true;
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assertEquals([...g.listed], []);
  // Someone else makes a group of that name: it is never used or removed.
  g.groups.set("vmac", false);
  await assertRejects(
    () => run("connectWorker", A, mac, c),
    Error,
    "guest group vmac exists",
  );
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assert(g.groups.has("vmac"));
  assertEquals(g.st.groupsRemoved, []);
});

Deno.test("a full Linux removal removes only a listed group userdel left, and unlists it", async () => {
  const g = guest(names, "linux");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assertEquals(g.st.groupsRemoved, ["vmac"]);
  assertEquals([...g.listed], []);
  assertEquals(c.workers.at(-1)!.userCreated, true);
});

Deno.test("a failed Linux groupdel keeps the name listed and fails the removal", async () => {
  const g = guest(names, "linux");
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  g.st.failGroupdel = true;
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
        mac,
        c,
      ),
    Error,
    "removing guest user vmac",
  );
  // The user went, the group stayed, and it is still ours: the next
  // removal takes it.
  assert(!g.users.has("vmac"));
  assertEquals([g.groups.has("vmac"), [...g.listed]], [true, ["vmac"]]);
  await run(
    "disconnectWorker",
    { confirm: true, id: "vmac", removeUser: true, user: "vmac" },
    mac,
    c,
  );
  assertEquals([g.groups.has("vmac"), [...g.listed]], [false, []]);
  // The leftover group's own groupdel failing keeps it listed too.
  g.groups.set("swamp-ext", true);
  g.listed.add("swamp-ext");
  g.st.failGroupdel = true;
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "x", removeUser: true, user: "swamp-ext" },
        mac,
        c,
      ),
    Error,
    "removing guest group swamp-ext",
  );
  assertEquals([...g.listed], ["swamp-ext"]);
});

Deno.test("a failed Linux useradd unlists the name only when no group is left", async () => {
  const g = guest(names, "linux");
  const mac = await runningVm(g, LINUX);
  g.st.failUseradd = true;
  await assertRejects(
    () => run("connectWorker", A, mac, ctx()),
    Error,
    "creating guest user vmac",
  );
  assertEquals([...g.listed], []);
  // A listed group of ours that useradd was given stays listed, and ours.
  g.groups.set("vmac", true);
  g.listed.add("vmac");
  g.st.failUseradd = true;
  await assertRejects(
    () => run("connectWorker", A, mac, ctx()),
    Error,
    "creating guest user vmac",
  );
  assertEquals([...g.listed], ["vmac"]);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  assertEquals(c.workers[0].connected, true);
});

Deno.test("a Linux create first drops listed names whose group is gone", async () => {
  const g = guest(names, "linux");
  g.listed.add("stale");
  const mac = await runningVm(g, LINUX);
  await run("connectWorker", A, mac, ctx());
  assertEquals([...g.listed], ["vmac"]);
});

Deno.test("a Linux directory service user is never used or removed, but its worker is detached", async () => {
  const g = guest(names, "linux");
  g.users.set("ldap", {
    uid: 5001,
    home: "/home/ldap",
    marked: false,
    directory: true,
  });
  const mac = await runningVm(g, LINUX);
  const c = ctx();
  await assertRejects(
    () => run("connectWorker", { ...A, id: "ldap", user: "ldap" }, mac, c),
    Error,
    "directory service",
  );
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "ldap", removeUser: true, user: "ldap" },
        mac,
        c,
      ),
    Error,
    "directory service",
  );
  // A worker an earlier version attached as that user: detaching it still
  // removes its files from the user's home.
  g.users.set("ldap", { ...g.users.get("ldap")!, directory: false });
  await run("connectWorker", { ...A, id: "ldap", user: "ldap" }, mac, c);
  g.users.set("ldap", { ...g.users.get("ldap")!, directory: true });
  assert(g.files.has("/home/ldap/.swamp-worker/ldap/token"));
  await run(
    "disconnectWorker",
    { confirm: true, id: "ldap", user: "ldap" },
    mac,
    c,
  );
  assert(!g.files.has("/home/ldap/.swamp-worker/ldap/token"));
  assert(g.users.has("ldap"));
});

Deno.test("the Linux lookup matches /etc/passwd on the whole name field, by exit status", async () => {
  let script = "";
  await lookupUser(
    (s) => {
      script = s;
      return Promise.resolve(ok("absent 0 none - 1000 - 0\n"));
    },
    "linux",
    "vmac",
  );
  assertStringIncludes(
    script,
    `if awk -F: -v u="$u" '$1 == u { f = 1 } END { exit !f }' /etc/passwd; then d=0; else d=1; fi`,
  );
});

Deno.test("a directory service user is never used or removed", async () => {
  const g = guest(names);
  g.users.set("ldap", {
    uid: 1200,
    home: "/Network/Users/ldap",
    marked: false,
    directory: true,
  });
  const mac = await runningVm(g);
  await assertRejects(
    () => run("connectWorker", { ...A, user: "ldap" }, mac, ctx()),
    Error,
    "directory service",
  );
  await assertRejects(
    () =>
      run(
        "disconnectWorker",
        { confirm: true, id: "x", removeUser: true, user: "ldap" },
        mac,
        ctx(),
      ),
    Error,
    "directory service",
  );
});

Deno.test("with only this extension's group left, the user gets the next free uid", async () => {
  const g = guest(names);
  g.groups.set("vmac", true);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  // No uid was kept anywhere: it is the next one after the agent's 501.
  assertEquals([g.st.createdWith, g.users.get("vmac")?.uid], [[601], 601]);
});

/** The argv `guestShell` hands `tart exec` for a script. */
async function shellArgv(
  asUser: { user: string; home: string } | undefined,
  script: string,
  args: string[] = [],
): Promise<string[]> {
  let got: string[] = [];
  const tart = {
    exec: (_vm: string, argv: string[]) => {
      got = argv;
      return Promise.resolve(ok());
    },
  } as unknown as Tart;
  await guestShell(tart, "vm", asUser)(script, args);
  return got;
}

Deno.test("a user's guestShell script runs in the user's home, not the caller's directory", async () => {
  const home = await Deno.makeTempDir({ prefix: "tart home 'q' " });
  const elsewhere = await Deno.makeTempDir();
  try {
    const argv = await shellArgv(
      { user: "vmac", home },
      'printf "%s|%s" "$(pwd -P)" "$1"',
      ["a b"],
    );
    assertEquals(argv.slice(0, 5), ["sudo", "-n", "-u", "vmac", "-H"]);
    // Run what sudo would, from another directory, with HOME left pointing
    // elsewhere: the script starts in the home it was given.
    const exec = (a: string[]) =>
      new Deno.Command(a[0], {
        args: a.slice(1),
        cwd: elsewhere,
        env: { HOME: elsewhere },
        stdout: "piped",
        stderr: "piped",
      }).output();
    const r = await exec(argv.slice(5));
    assertEquals(r.code, 0, new TextDecoder().decode(r.stderr));
    assertEquals(
      new TextDecoder().decode(r.stdout),
      `${await Deno.realPath(home)}|a b`,
    );
    // A home that cannot be entered stops the script before it runs.
    const gone = await shellArgv(
      { user: "vmac", home: `${home}/missing` },
      "echo ran",
    );
    const g = await exec(gone.slice(5));
    assertEquals(g.code, NO_HOME);
    assertEquals(new TextDecoder().decode(g.stdout), "");
  } finally {
    await Deno.remove(home, { recursive: true });
    await Deno.remove(elsewhere, { recursive: true });
  }
});

Deno.test("the agent's own guestShell script is passed as it is, without sudo", async () => {
  assertEquals(await shellArgv(undefined, "echo hi", ["x"]), [
    "/bin/sh",
    "-c",
    "echo hi",
    "sh",
    "x",
  ]);
});

Deno.test("a new user installs swamp after the agent's home is closed", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  assertEquals(g.st.agentHomeOpen, false, "the agent's home is closed");
  assert(g.installed.size > 0, "swamp was installed for the user");
  assertEquals(g.svc(LA).running, true);
});

Deno.test("a worker whose user's home is gone still disconnects", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  g.users.get("vmac")!.homeGone = true;
  await run("disconnectWorker", { confirm: true, id: "vmac" }, mac, c);
  assertEquals(g.svc(LA).running, false);
  assert(!g.files.has(`/Library/LaunchDaemons/${LA}.plist`));
  assertEquals(c.workers[1].changed, true);
});

// --- Workers an earlier version installed, under com.ehazlett.tart ----------

const OLD_LA = `${LEGACY_GUEST_LABEL}.vmac`;

/**
 * Make a connected worker look as an earlier version left it: its plist under
 * the old label (the new one kept too when `keepNew`), and its service
 * running under the old label.
 */
function toOld(
  g: ReturnType<typeof guest>,
  label: string,
  plist: string,
  keepNew = false,
) {
  const old = label.replace(GUEST_LABEL, LEGACY_GUEST_LABEL);
  const f = g.files.get(plist)!;
  g.files.set(plist.replace(label, old), {
    ...f,
    text: f.text.replace(
      `<string>${label}</string>`,
      `<string>${old}</string>`,
    ),
  });
  g.services.set(old, { ...g.svc(label) });
  if (!keepNew) {
    g.files.delete(plist);
    g.services.delete(label);
  }
  return { old, plist: plist.replace(label, old) };
}

const AGENT_PLIST = `/Users/admin/Library/LaunchAgents/${GUEST_LABEL}.plist`;
const DAEMON_A = `/Library/LaunchDaemons/${LA}.plist`;

Deno.test("the macOS scan names both labels' plists in both directories", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  await run("listWorkers", {}, mac, ctx());
  const scan = g.scripts.find((x) => x.startsWith("# tart: worker scan"))!;
  const list = /^for f in (.+); do$/m.exec(scan)![1].split(" ");
  for (const p of ["dev", "com"]) {
    assert(
      list.includes(
        `"$1"/Library/LaunchAgents/${p}.ehazlett.tart.guest-worker*.plist`,
      ),
      p,
    );
    assert(
      list.includes(
        `/Library/LaunchDaemons/${p}.ehazlett.tart.guest-worker*.plist`,
      ),
      p,
    );
  }
});

Deno.test("old-label workers are listed as they are", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", A, mac, c);
  const d = toOld(g, GUEST_LABEL, AGENT_PLIST);
  const a = toOld(g, LA, DAEMON_A);
  await run("listWorkers", {}, mac, c);
  const l = c.lists[0];
  assertEquals(
    l.workers.map((
      w,
    ) => [
      w.id,
      w.user,
      w.service.name,
      w.service.path,
      w.running,
      w.enrolledAs,
    ]),
    [
      ["", "admin", d.old, d.plist, true, "build-01"],
      ["vmac", "vmac", a.old, a.plist, true, "vmac-worker"],
    ],
  );
  assertEquals(l.skipped, []);
});

Deno.test("disconnectWorker and disconnectWorkers remove old-label workers", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  await run("connectWorker", A, mac, c);
  const d = toOld(g, GUEST_LABEL, AGENT_PLIST);
  const a = toOld(g, LA, DAEMON_A);
  await run("disconnectWorker", { confirm: true, id: "vmac" }, mac, c);
  assert(!g.files.has(a.plist));
  assertEquals(g.services.get(a.old)!.running, false);
  assert(!g.files.has("/Users/vmac/.swamp-worker/vmac/token"));
  assertEquals(c.workers.at(-1)!.changed, true);
  await run("disconnectWorkers", { confirm: true }, mac, c);
  assert(!g.files.has(d.plist));
  assertEquals(g.services.get(d.old)!.running, false);
  assert(!g.files.has("/Users/admin/.swamp-worker/token"));
  assertEquals(c.lists.at(-1)!.removed, true);
});

Deno.test("connectWorker moves an old-label worker, keeping its token and cache", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  const p = workerPaths("/Users/vmac", "vmac", true);
  g.files.set(`${p.cache}/blob`, { text: "cached", owner: "vmac" });
  const a = toOld(g, LA, DAEMON_A);
  await run("connectWorker", A, mac, c);
  assert(!g.files.has(a.plist));
  assertEquals(g.services.get(a.old)!.running, false);
  assertStringIncludes(g.files.get(DAEMON_A)!.text, `<string>${LA}</string>`);
  assertEquals(g.svc(LA).running, true);
  assertEquals(g.files.get(p.token)?.text, TOKEN_A);
  assertEquals(g.files.get(`${p.cache}/blob`)?.text, "cached");
  const w = c.workers.at(-1)!;
  assertEquals([w.service.name, w.changed, w.connected], [LA, true, true]);
  // Done once: again, nothing changes.
  await run("connectWorker", A, mac, c);
  assertEquals(c.workers.at(-1)!.changed, false);
});

Deno.test("an old-label worker whose user changes is taken down in full", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  const a = toOld(g, LA, DAEMON_A);
  await run("connectWorker", { ...A, user: "vmac2" }, mac, c);
  assert(!g.files.has(a.plist));
  assertEquals(g.services.get(a.old)!.running, false);
  assert(!g.files.has("/Users/vmac/.swamp-worker/vmac/token"));
  assertStringIncludes(g.files.get(DAEMON_A)!.text, "<string>vmac2</string>");
  assertEquals(g.svc(LA).running, true);
});

Deno.test("an id with both an old and a new service is removed whole, and recorded as the new", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", A, mac, c);
  const a = toOld(g, LA, DAEMON_A, true);
  await run("listWorkers", {}, mac, c);
  assertEquals(
    c.lists[0].workers.map((w) => w.service.name),
    [OLD_LA, LA],
  );
  await run("disconnectWorker", { confirm: true, id: "vmac" }, mac, c);
  assert(!g.files.has(a.plist) && !g.files.has(DAEMON_A));
  assertEquals([g.services.get(a.old)!.running, g.svc(LA).running], [
    false,
    false,
  ]);
  assertEquals(c.workers.at(-1)!.service.name, LA);
  // disconnectWorkers records the new one last too.
  await run("connectWorker", A, mac, c);
  toOld(g, LA, DAEMON_A, true);
  const n = c.workers.length;
  await run("disconnectWorkers", { confirm: true }, mac, c);
  assertEquals(
    c.workers.slice(n).map((
      w,
    ) => [c.instances[c.workers.indexOf(w)], w.service.name]),
    [["worker-vmac", OLD_LA], ["worker-vmac", LA]],
  );
  assert(!g.files.has(a.plist) && !g.files.has(DAEMON_A));
});

Deno.test("connectWorker moves the default worker's old LaunchAgent, keeping its token", async () => {
  const g = guest(names);
  const mac = await runningVm(g);
  const c = ctx();
  await run("connectWorker", CONNECT, mac, c);
  const d = toOld(g, GUEST_LABEL, AGENT_PLIST);
  await run("connectWorker", CONNECT, mac, c);
  assert(!g.files.has(d.plist));
  assertEquals(g.services.get(d.old)!.running, false);
  assertStringIncludes(
    g.files.get(AGENT_PLIST)!.text,
    `<string>${GUEST_LABEL}</string>`,
  );
  assertEquals(g.svc(GUEST_LABEL).running, true);
  assertEquals(g.files.get("/Users/admin/.swamp-worker/token")?.text, TOKEN);
  assertEquals(c.workers.at(-1)!.service.name, GUEST_LABEL);
});
