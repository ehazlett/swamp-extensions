import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { jobLabel, parsePrint, renderPlist } from "./launchd.ts";
import { parseGet, parseList, setArgs, stateOf } from "./tart.ts";
import { sdQuote } from "./worker.ts";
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
    "gui/501/com.ehazlett.tart.dev = {",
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
