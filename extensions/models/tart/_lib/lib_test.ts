import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { jobLabel, parsePrint, renderPlist } from "./launchd.ts";
import { parseGet, parseList, setArgs, stateOf } from "./tart.ts";
import {
  connectArgs,
  GUEST_LABEL,
  GUEST_PATH,
  guestPlist,
  hostPlist,
  sdQuote,
  serviceNames,
  workerPaths,
} from "./worker.ts";
import { kept, OUTPUT_BYTES } from "./guest.ts";

// Captured from tart 2.42.0 (openai/tools) on macOS 26.6.2. Tart escapes `/`
// in names. The last list entry is the shape older releases print, without
// State or SizeOnDisk.
const LIST = `[
  {
    "Disk" : 20,
    "Running" : false,
    "Accessed" : "2026-11-19T13:55:11Z",
    "Source" : "local",
    "Size" : 5,
    "State" : "stopped",
    "Name" : "tart-smoke"
  },
  {
    "Disk" : 20,
    "Running" : false,
    "Accessed" : "2026-11-19T13:55:11Z",
    "Source" : "OCI",
    "Size" : 5,
    "State" : "stopped",
    "Name" : "ghcr.io\\/cirruslabs\\/ubuntu:latest"
  },
  {"Disk":20,"Size":4,"Name":"old","Running":true,"Source":"local"}
]`;

const GET = `{
  "State" : "stopped",
  "DiskFormat" : "raw",
  "Display" : "1024x768",
  "Running" : false,
  "Memory" : 2048,
  "OS" : "linux",
  "Disk" : 20,
  "Size" : "5.257",
  "CPU" : 2,
  "MACAddress" : "a2:aa:a9:aa:c7:63"
}`;

Deno.test("parseList keeps source and state; older output has no State", () => {
  assertEquals(parseList(LIST), [
    {
      name: "tart-smoke",
      source: "local",
      state: "stopped",
      diskGb: 20,
      sizeGb: 5,
      sizeOnDiskGb: null,
      accessed: "2026-11-19T13:55:11Z",
    },
    {
      name: "ghcr.io/cirruslabs/ubuntu:latest",
      source: "oci",
      state: "stopped",
      diskGb: 20,
      sizeGb: 5,
      sizeOnDiskGb: null,
      accessed: "2026-11-19T13:55:11Z",
    },
    {
      name: "old",
      source: "local",
      state: "running",
      diskGb: 20,
      sizeGb: 4,
      sizeOnDiskGb: null,
      accessed: null,
    },
  ]);
});

Deno.test("parseGet reads settings and state", () => {
  assertEquals(parseGet(GET), {
    os: "linux",
    cpu: 2,
    memoryMb: 2048,
    diskGb: 20,
    display: "1024x768",
    state: "stopped",
  });
  assertEquals(
    parseGet(GET.replace(`"stopped"`, `"suspended"`)).state,
    "suspended",
  );
  assertThrows(
    () => parseGet(GET.replace(`"linux"`, `"windows"`)),
    Error,
    "unknown OS",
  );
});

Deno.test("stateOf falls back to Running", () => {
  assertEquals(stateOf(true), "running");
  assertEquals(stateOf(false, "Weird"), "stopped");
});

Deno.test("setArgs changes only what differs", () => {
  const vm = parseGet(GET);
  assertEquals(setArgs(vm, {}), []);
  assertEquals(setArgs(vm, { cpu: 2, memoryMb: 4096, display: "1920x1080" }), [
    "--memory",
    "4096",
    "--display",
    "1920x1080",
  ]);
});

Deno.test("parsePrint reads the job's own fields, not nested ones", () => {
  const text = [
    "gui/501/dev.ehazlett.tart.dev = {",
    "\tactive count = 1",
    "\tstate = running",
    "\tenvironment = {",
    "\t\tstate = nope",
    "\t\tpid = 1",
    "\t}",
    "\tpid = 4242",
    "\tlast exit code = (never exited)",
    "}",
  ].join("\n");
  assertEquals(parsePrint(text), {
    state: "running",
    pid: 4242,
    lastExit: "(never exited)",
  });
});

Deno.test("renderPlist escapes XML and restarts only after failure", () => {
  const p = renderPlist({
    label: jobLabel("dev"),
    program: "/opt/homebrew/bin/tart",
    args: ["run", "a&b"],
    env: { TART_HOME: "/Volumes/<x>" },
    log: "/tmp/dev.log",
    runAtLoad: true,
  });
  assertEquals(p.includes("<string>a&amp;b</string>"), true);
  assertEquals(p.includes("<string>/Volumes/&lt;x&gt;</string>"), true);
  assertEquals(p.includes("<key>SuccessfulExit</key>\n\t\t<false/>"), true);
  assertEquals(p.includes("<key>RunAtLoad</key>\n\t<true/>"), true);
});

Deno.test("sdQuote keeps systemd from expanding % and $", () => {
  assertEquals(
    sdQuote('wss://h/w?x=%2F&y=$HOME"\\'),
    '"wss://h/w?x=%%2F&y=$$HOME\\"\\\\"',
  );
});

Deno.test("kept flags a stream it cut, and only that one", () => {
  const k = kept({ stdout: "x".repeat(OUTPUT_BYTES + 1), stderr: "short" });
  assertEquals(k.stdout, `…${"x".repeat(OUTPUT_BYTES)}`);
  assertEquals([k.stdoutTruncated, k.stderrTruncated], [true, false]);
  assertEquals(k.stderr, "short");
});

const SPEC = {
  url: "wss://swamp.example.com/",
  labels: { b: "2", a: "1" },
  serverToken: false,
};

Deno.test("connectArgs adds --concurrency only when it is set", () => {
  const p = workerPaths("/Users/u", "sylo");
  assertEquals(connectArgs(p, SPEC), [
    "worker",
    "connect",
    "wss://swamp.example.com/",
    "--token-file",
    "/Users/u/.swamp-worker/sylo/token",
    "--cache-dir",
    "/Users/u/.swamp-worker/sylo/cache",
    "--label",
    "a=1",
    "--label",
    "b=2",
    "--no-color",
  ]);
  const c = connectArgs(p, { ...SPEC, concurrency: "auto" });
  assertEquals(c.slice(7, 9), ["--concurrency", "auto"]);
});

Deno.test("host worker names and paths sit beside the guest ones", () => {
  // The guest's are as they were.
  assertEquals(serviceNames("sylo").label, `${GUEST_LABEL}.sylo`);
  const g = workerPaths("/Users/u", "sylo");
  assertEquals(
    g.plist,
    `/Users/u/Library/LaunchAgents/${GUEST_LABEL}.sylo.plist`,
  );
  assertEquals(g.plists, [g.plist]);
  const label = "dev.ehazlett.tart._host-worker.sylo";
  assertEquals(serviceNames("sylo", "host").label, label);
  const gui = workerPaths("/Users/u", "sylo", false, "host", "gui/501");
  const user = workerPaths("/Users/u", "sylo", false, "host", "user/501");
  assertEquals(gui.plist, `/Users/u/Library/LaunchAgents/${label}.plist`);
  assertEquals(user.plist, `/Users/u/.swamp-worker/sylo/${label}.plist`);
  assertEquals(gui.plists, user.plists);
  assertEquals(gui.plists, [gui.plist, user.plist]);
  assertEquals(gui.dir, g.dir);
  assertEquals(gui.marker, "/Users/u/.swamp-worker/sylo/.tart-host-worker");
});

Deno.test("hostPlist sets the jobs' PATH, by default the guest's", () => {
  const u = { home: "/Users/u", uid: 501, user: "u" };
  const t = {
    id: "sylo",
    user: u,
    daemon: false,
    kind: "host" as const,
    domain: "gui/501" as const,
  };
  const bin = "/Users/u/.local/bin/swamp";
  const plain = hostPlist(u, SPEC, t, bin);
  assert(plain.includes(`<key>PATH</key>\n\t\t<string>${GUEST_PATH}</string>`));
  assert(
    plain.includes("<string>dev.ehazlett.tart._host-worker.sylo</string>"),
  );
  assert(!plain.includes("<key>UserName</key>"));
  const cargo = hostPlist(
    u,
    { ...SPEC, path: "/Users/u/.cargo/bin:/usr/bin" },
    t,
    bin,
  );
  assert(cargo.includes("<string>/Users/u/.cargo/bin:/usr/bin</string>"));
  // A guest plist keeps its PATH whatever the spec says.
  assert(guestPlist(u, { ...SPEC, path: "/x" }).includes(GUEST_PATH));
});
