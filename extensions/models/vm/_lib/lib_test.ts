import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  allocateIp,
  defaultGateway,
  inSubnet,
  intToIp,
  ipToInt,
  macFor,
  parseCidr,
  tapName,
} from "./ipam.ts";
import {
  renderMetaData,
  renderNetworkConfig,
  renderUserData,
  TRIM_SETUP,
} from "./cloudinit.ts";
import { ChClient, type ChTransport, parseHttpResponse } from "./chapi.ts";
import { parseShow } from "../../_lib/host/systemd.ts";
import { renderDropIn, unitName } from "./supervisor/systemd.ts";
import { createBlank, grow, usage } from "./disk.ts";
import { shQuote } from "../../_lib/host/exec.ts";

const enc = new TextEncoder();

Deno.test("ipam: int conversions round-trip", () => {
  assertEquals(intToIp(ipToInt("10.210.0.7")), "10.210.0.7");
  assertEquals(ipToInt("255.255.255.255"), 0xffffffff);
  assertThrows(() => ipToInt("10.0.0.256"));
  assertThrows(() => ipToInt("10.0.0"));
});

Deno.test("ipam: parseCidr validates network address and prefix", () => {
  const c = parseCidr("10.210.0.0/24");
  assertEquals(intToIp(c.network), "10.210.0.0");
  assertEquals(intToIp(c.broadcast), "10.210.0.255");
  assertThrows(
    () => parseCidr("10.210.0.5/24"),
    Error,
    "did you mean 10.210.0.0/24",
  );
  assertThrows(() => parseCidr("10.0.0.0/31"));
});

Deno.test("ipam: allocation skips used addresses and exhausts", () => {
  const c = parseCidr("10.210.0.0/29"); // hosts .1-.6
  assertEquals(defaultGateway(c), "10.210.0.1");
  assertEquals(allocateIp(c, ["10.210.0.1"]), "10.210.0.2");
  assertEquals(
    allocateIp(c, ["10.210.0.1", "10.210.0.2", "10.210.0.4"]),
    "10.210.0.3",
  );
  const all = ["1", "2", "3", "4", "5", "6"].map((n) => `10.210.0.${n}`);
  assertThrows(() => allocateIp(c, all), Error, "no free addresses");
  assert(inSubnet(c, "10.210.0.6"));
  assert(!inSubnet(c, "10.210.0.7")); // broadcast
  assert(!inSubnet(c, "10.210.0.0")); // network
});

Deno.test("ipam: deterministic MAC and TAP names", async () => {
  const m = await macFor("lan/web01");
  assertMatch(m, /^02(:[0-9a-f]{2}){5}$/);
  assertEquals(m, await macFor("lan/web01"));
  assert(m !== (await macFor("lan/web02")));
  const t = await tapName("a-very-long-vm-name-that-goes-on", 3);
  assert(t.length <= 15, t);
  assertMatch(t, /^noxt[0-9a-f]{8}3$/);
});

Deno.test("cloud-init: user-data enables TRIM and growpart, includes keys", () => {
  const ud = renderUserData({
    hostname: "web01",
    instanceId: "i-1",
    sshAuthorizedKeys: ["ssh-ed25519 AAA"],
    packages: ["htop"],
  });
  assert(ud.startsWith("#cloud-config\n"));
  const doc = JSON.parse(ud.slice("#cloud-config\n".length));
  assertEquals(doc.ssh_authorized_keys, ["ssh-ed25519 AAA"]);
  assertEquals(doc.packages, ["htop"]);
  assertEquals(doc.runcmd[0], ["sh", "-c", TRIM_SETUP]);
  assert(TRIM_SETUP.includes("systemctl enable --now fstrim.timer"));
  assert(TRIM_SETUP.includes("/etc/periodic/weekly/fstrim"));
  assertEquals(doc.growpart.mode, "auto");
});

Deno.test("cloud-init: raw user-data override is passed through", () => {
  assertEquals(
    renderUserData({
      hostname: "x",
      instanceId: "i",
      userData: "#!/bin/sh\necho hi",
    }),
    "#!/bin/sh\necho hi\n",
  );
});

Deno.test("cloud-init: meta-data and static network-config", () => {
  assertEquals(
    JSON.parse(renderMetaData({ hostname: "web01", instanceId: "i-1" })),
    {
      "instance-id": "i-1",
      "local-hostname": "web01",
    },
  );
  const net = JSON.parse(renderNetworkConfig([
    {
      mac: "02:00:00:00:00:01",
      ip: "10.210.0.2",
      prefix: 24,
      gateway: "10.210.0.1",
      nameservers: ["1.1.1.1"],
    },
    {
      mac: "02:00:00:00:00:02",
      ip: "10.211.0.2",
      prefix: 24,
      gateway: "10.211.0.1",
    },
    { mac: "02:00:00:00:00:03" },
  ]));
  assertEquals(net.version, 2);
  assertEquals(net.ethernets.eth0.addresses, ["10.210.0.2/24"]);
  assertEquals(net.ethernets.eth0.routes, [{
    to: "default",
    via: "10.210.0.1",
  }]);
  assertEquals(net.ethernets.eth1.routes, undefined, "only one default route");
  assertEquals(net.ethernets.eth2.dhcp4, true);
});

Deno.test("chapi: parses complete responses and waits for partial ones", () => {
  const body = '{"state":"Running"}';
  const full =
    `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  assertEquals(parseHttpResponse(enc.encode(full)), { status: 200, body });
  assertEquals(parseHttpResponse(enc.encode(full.slice(0, -3))), null);
  assertEquals(
    parseHttpResponse(enc.encode("HTTP/1.1 204 No Content\r\n\r\n")),
    { status: 204, body: "" },
  );
  assertThrows(() => parseHttpResponse(enc.encode("garbage\r\n\r\n")));
});

Deno.test("systemd: parseShow and unit rendering", () => {
  const s = parseShow(
    "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\nUnitFileState=enabled\n",
  );
  assertEquals(s.mainPid, 4242);
  assertEquals(s.activeState, "active");
  assertEquals(unitName("web01"), "nox-vm@web01.service");
  const d = renderDropIn({
    name: "web01",
    workDir: "/var/lib/nox/vms/web01",
    command: [],
    launch: {
      apiSocket: "/a",
      vsockSocket: "/v",
      nics: [],
      disks: [],
      stopTimeoutSeconds: 30,
    },
    autostart: true,
    stopTimeoutSeconds: 30,
  }, "/opt/nox/nox-host/nox-host");
  assert(
    d.includes(
      "ExecStart=/opt/nox/nox-host/nox-host vm run /var/lib/nox/vms/web01/launch.json",
    ),
  );
});

Deno.test("exec: shQuote", () => {
  assertEquals(shQuote("path=/a/b,id=disk0"), "path=/a/b,id=disk0");
  assertEquals(shQuote("a b"), "'a b'");
});

Deno.test("disk: blank files are sparse, grow refuses to shrink", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const p = `${dir}/v.raw`;
    await createBlank(p, 1024 ** 3);
    const u = await usage(p);
    assertEquals(u.sizeBytes, 1024 ** 3);
    assert(
      u.allocatedBytes < 1024 * 1024,
      `expected sparse, got ${u.allocatedBytes}`,
    );
    assertEquals(await grow(p, 2 * 1024 ** 3), true);
    assertEquals(await grow(p, 2 * 1024 ** 3), false);
    await assertRejects(() => grow(p, 1024), Error, "refusing to shrink");
    await assertRejects(() => createBlank(p, 1));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("console keys are ed25519 in OpenSSH format and ssh-keygen accepts them", async () => {
  const { generateSshKeypair, fingerprintOfLine } = await import(
    "../../_lib/host/sshkey.ts"
  );
  const k = await generateSshKeypair("nox-console@vm1");
  assertEquals(k.publicKey.split(" ")[0], "ssh-ed25519");
  assertEquals(k.publicKey.split(" ")[2], "nox-console@vm1");
  assertEquals(await fingerprintOfLine(k.publicKey), k.fingerprint);
  assertEquals(await fingerprintOfLine("not a key"), null);
  assert(k.privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n"));
  const other = await generateSshKeypair("nox-console@vm1");
  assert(other.fingerprint !== k.fingerprint);
  let keygen = true;
  try {
    await new Deno.Command("ssh-keygen", {
      args: ["-?"],
      stderr: "null",
      stdout: "null",
    }).output();
  } catch {
    keygen = false;
  }
  if (!keygen) return;
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/k`, k.privateKey, { mode: 0o600 });
    const out = await new Deno.Command("ssh-keygen", {
      args: ["-y", "-f", `${dir}/k`],
    }).output();
    assertEquals(
      new TextDecoder().decode(out.stdout).trim().split(" ").slice(0, 2),
      k.publicKey.split(" ").slice(0, 2),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cloud-init writes resolv.conf only when the guest has none", async () => {
  const { resolvConfBootcmd, renderUserData } = await import("./cloudinit.ts");
  assertEquals(resolvConfBootcmd([]), null);
  assertEquals(
    resolvConfBootcmd(["1.1.1.1; rm -rf /"]),
    null,
    "only addresses get through",
  );
  const cmd = resolvConfBootcmd(["1.1.1.1", "9.9.9.9"])!;
  const dir = await Deno.makeTempDir();
  try {
    const run = (c: string) =>
      new Deno.Command("sh", {
        args: ["-c", c.replaceAll("/etc/resolv.conf", `${dir}/resolv.conf`)],
      }).output();
    await run(cmd);
    assertEquals(
      await Deno.readTextFile(`${dir}/resolv.conf`),
      "nameserver 1.1.1.1\nnameserver 9.9.9.9\n",
    );
    await Deno.writeTextFile(`${dir}/resolv.conf`, "nameserver 127.0.0.53\n");
    await run(cmd);
    assertEquals(
      await Deno.readTextFile(`${dir}/resolv.conf`),
      "nameserver 127.0.0.53\n",
      "an existing file is left alone",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  const ud = JSON.parse(
    renderUserData({ hostname: "h", instanceId: "i", nameservers: ["1.1.1.1"] })
      .replace(/^#cloud-config\n/, ""),
  );
  assertEquals(ud.bootcmd, [["sh", "-c", resolvConfBootcmd(["1.1.1.1"])]]);
  assertEquals(
    JSON.parse(
      renderUserData({ hostname: "h", instanceId: "i" }).replace(
        /^#cloud-config\n/,
        "",
      ),
    ).bootcmd,
    undefined,
  );
});

Deno.test("chapi: vsock hot-add and detection", async () => {
  const calls: [string, string, string | undefined][] = [];
  let vsock: unknown = null;
  const fake: ChTransport = (_sock, method, endpoint, body) => {
    calls.push([method, endpoint, body]);
    if (endpoint === "vm.add-vsock") {
      vsock = JSON.parse(body!);
      return Promise.resolve({ status: 204, body: "" });
    }
    return Promise.resolve({
      status: 200,
      body: JSON.stringify({ state: "Running", config: { vsock } }),
    });
  };
  const ch = new ChClient("/x/api.sock", fake);
  assertEquals(await ch.hasVsock(), false);
  await ch.addVsock(3, "/var/lib/nox/vms/a/vsock.sock");
  assertEquals(calls[1], [
    "PUT",
    "vm.add-vsock",
    JSON.stringify({ cid: 3, socket: "/var/lib/nox/vms/a/vsock.sock" }),
  ]);
  assertEquals(await ch.hasVsock(), true);
  await assertRejects(() => ch.addVsock(2, "/s"), Error, "cid");
});

Deno.test("migrate: endpoint host, port pick, send outcome, incoming drop-in", async () => {
  const m = await import("./migrate.ts");
  assertEquals(m.endpointHost("10.89.1.3:51822"), "10.89.1.3");
  assertEquals(m.endpointHost("[fd00::5]:51820"), "fd00::5");
  assertEquals(
    m.pickPort(
      "LISTEN 0 4096 0.0.0.0:7460 0.0.0.0:*\nLISTEN 0 4096 [::]:22 [::]:*\n",
    ),
    7461,
  );
  assertEquals(m.pickPort(""), 7460);
  const out = m.sendOutcome(
    '{"phase":"disk-full"}\nnoise\n{"phase":"done","pausedMs":443}\n',
  );
  assertEquals(out.done?.pausedMs, 443);
  assertEquals(
    m.sendOutcome('{"phase":"failed","error":"boom"}').error,
    "boom",
  );
  const d = m.renderIncomingDropIn(
    "/opt/nox/cloud-hypervisor/v54.0/cloud-hypervisor",
    "/var/lib/nox/vms/rc",
  );
  assert(
    d.includes(
      "ExecStart=\nExecStart=/opt/nox/cloud-hypervisor/v54.0/cloud-hypervisor --api-socket path=/var/lib/nox/vms/rc/api.sock",
    ),
  );
  assertEquals(
    m.incomingDropInPath("nox-vm@rc.service"),
    "/run/systemd/system/nox-vm@rc.service.d/50-incoming.conf",
  );
  assert(
    "50-incoming.conf" > "10-launch.conf",
    "sorts after the launch drop-in",
  );
});

Deno.test("migrate: progress lines read the way the UI parses them", async () => {
  const { progressText } = await import("./migrate.ts");
  assertEquals(
    progressText({
      phase: "disk-full-progress",
      disk: "/v/rc-root.raw",
      done: 1.2e9,
      total: 2.4e9,
    }),
    "Copying rc-root.raw: 1.2 of 2.4 GB",
  );
  assertEquals(
    progressText({ phase: "memory-progress", passes: 12, bytes: 3.1e9 }),
    "Memory: 3.1 GB sent",
  );
  assertEquals(
    progressText({ phase: "done", precopy: true, elapsedMs: 41_200 }),
    "Disks copied while running, in 41.2 s",
  );
  assertEquals(
    progressText({ phase: "done", offline: true, pausedMs: 1_800 }),
    "Disks moved: 1.8 s while stopped",
  );
  assertEquals(
    progressText({
      phase: "done",
      pausedMs: 2_200,
      holdMs: 0,
      memoryPasses: 0,
      memoryBytes: 0,
    }),
    "Disks moved: 2.2 s while stopped",
  );
  assertEquals(
    progressText({
      phase: "disk-stopped",
      disk: "/v/rc-root.raw",
      stats: { dataRecords: 14 },
    }),
    "Stopped: last disk changes for rc-root.raw, 14 blocks",
  );
  assertEquals(
    progressText({
      phase: "memory-progress",
      passes: 61,
      bytes: 4.1e9,
      total: 4294967296,
    }),
    "Memory: 4.1 of 4.3 GB sent",
  );
  assertEquals(
    progressText({
      phase: "memory-progress",
      passes: 70,
      bytes: 5e9,
      total: 4294967296,
    }),
    "Memory: 4.3 of 4.3 GB sent",
  );
  assertEquals(
    progressText({ phase: "done", pausedMs: 443, holdMs: 389 }),
    "Moved: paused 443 ms (389 ms of it for the disks)",
  );
  assertEquals(progressText({ phase: "listening" }), null);
});

Deno.test("worthWriting: on change (volatile fields aside), or after the heartbeat", async () => {
  const { worthWriting } = await import("../../_lib/host/worthwriting.ts");
  const now = Date.parse("2026-11-08T18:00:00Z");
  const prev = {
    state: "running",
    agent: { v: "a" },
    syncedAt: "2026-11-08T17:59:00Z",
  };
  assertEquals(
    worthWriting(null, prev, ["syncedAt"], "syncedAt", now),
    true,
    "first",
  );
  assertEquals(
    worthWriting(
      prev,
      { agent: { v: "a" }, state: "running", syncedAt: "2026-11-08T18:00:00Z" },
      ["syncedAt"],
      "syncedAt",
      now,
    ),
    false,
    "only the stamp (and key order)",
  );
  assertEquals(
    worthWriting(
      prev,
      { ...prev, state: "stopped" },
      ["syncedAt"],
      "syncedAt",
      now,
    ),
    true,
  );
  assertEquals(
    worthWriting(
      { ...prev, syncedAt: "2026-11-08T17:49:00Z" },
      prev,
      ["syncedAt"],
      "syncedAt",
      now,
    ),
    true,
    "heartbeat",
  );
});

Deno.test("keysDue: no console key, nothing to do; no keys data, out of sync, or checked over an hour ago, due", async () => {
  const { keysDue, keysHash } = await import("./vmstatus.ts");
  const pub =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIConsoleConsoleConsoleConsoleConsoleCon nox-console@web";
  const now = Date.parse("2026-11-08T19:00:00Z");
  const keys = [{
    label: "a",
    publicKey: "ssh-ed25519 AAAA a",
    fingerprint: "f",
    addedAt: "t",
    addedBy: null,
  }];
  const k = {
    keys,
    loginUser: "ubuntu",
    status: "in-sync",
    desiredHash: "",
    appliedHash: await keysHash(pub, keys),
    appliedAt: "t",
    checkedAt: "2026-11-08T18:30:00Z",
    driftFixedAt: null,
    unmanagedKeys: 0,
    lastError: null,
  };
  assertEquals(await keysDue(null, k, now), false);
  assertEquals(await keysDue(pub, null, now), true);
  assertEquals(await keysDue(pub, k, now), false);
  assertEquals(
    await keysDue(pub, { ...k, checkedAt: "2026-11-08T17:30:00Z" }, now),
    true,
  );
  assertEquals(
    await keysDue(
      pub,
      { ...k, keys: [...keys, { ...keys[0], label: "b" }] },
      now,
    ),
    true,
  );
  assertEquals(await keysDue(pub, { ...k, status: "pending" }, now), true);
});
