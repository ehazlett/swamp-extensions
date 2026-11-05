import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1.0.19";
import { behavior as network, renderNft, renderUp, resolveConfig } from "./network.ts";
import { buildPlan, deriveState, resizedSpec } from "./cloud-hypervisor.ts";
import { renderNetworkConfig, renderUserData } from "./_lib/cloudinit.ts";
import { checkOverlaySubnet, renderDnsmasq, renderDnsUnit, renderFirewall, renderHosts, renderUp as renderOverlayUp, renderWgConf } from "./_lib/overlay.ts";
import { parseWgDump } from "./overlay-member.ts";
import { checkRules, compileRules, parsePorts } from "./_lib/overlayrules.ts";
import { healthIssues, inUse, isDrift } from "./host.ts";
import { renderDropIn, SystemdSupervisor } from "./_lib/supervisor/systemd.ts";
import { denoRunner } from "./_lib/exec.ts";
import { CLOUD_HYPERVISOR, compareVersions, DEFAULT_CH_VERSION, DEFAULT_FW_TAG, LATEST_CH_VERSION } from "./_lib/artifacts.ts";
import { checkRatio, checkStorageDir, effectiveCapacity, readHostConfig, writeHostConfig } from "./_lib/hostconfig.ts";

const netGlobals = {
  bridge: "nox0",
  subnet: "10.210.0.0/24",
  nat: true,
  nameservers: ["1.1.1.1"],
  dataDir: "/var/lib/nox",
};

/** Minimal in-memory context that mimics swamp's data APIs for one behavior. */
function fakeCtx<G>(name: string, globalArgs: G) {
  const store = new Map<string, { spec: string; data: Record<string, unknown> }>();
  return {
    store,
    ctx: {
      globalArgs,
      definition: { name },
      logger: { info() {}, warning() {} },
      writeResource: (spec: string, inst: string, data: Record<string, unknown>) => {
        store.set(inst, { spec, data });
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) => Promise.resolve(store.get(inst)?.data ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      readModelData: (_model: string, spec?: string) =>
        Promise.resolve(
          [...store.entries()].filter(([, v]) => !spec || v.spec === spec).map(([n, v]) => ({
            name: n,
            attributes: v.data,
          })),
        ),
    },
  };
}

Deno.test("network: config resolution and rendering", () => {
  const c = resolveConfig("lan", netGlobals);
  assertEquals(c.gateway, "10.210.0.1");
  assertEquals(c.nftTable, "nox_lan");
  assert(renderUp(c).includes("ip addr replace 10.210.0.1/24 dev nox0"));
  assert(renderUp(c).includes("nft -f /var/lib/nox/networks/lan/nat.nft"));
  const nft = renderNft(c);
  assert(nft.includes("ip saddr 10.210.0.0/24 ip daddr != 10.210.0.0/24 masquerade"));
  assert(nft.includes("delete table ip nox_lan"), "replaces only its own table");
  assertThrows(() => resolveConfig("lan", { ...netGlobals, gateway: "10.9.9.9" }), Error, "not inside");
  assert(!renderUp(resolveConfig("lan", { ...netGlobals, nat: false })).includes("nat.nft"));
});

Deno.test("network: allocate is idempotent, unique, and honours requests", async () => {
  const { ctx, store } = fakeCtx("lan", netGlobals);
  // allocate works from what `ensure` applied; seed that record.
  const c = resolveConfig("lan", netGlobals);
  store.set("network", { spec: "network", data: { ...c, unit: "u", active: true, leases: 0, syncedAt: "" } });
  await network.methods.allocate.execute({ vm: "web01" }, ctx);
  await network.methods.allocate.execute({ vm: "web02" }, ctx);
  await network.methods.allocate.execute({ vm: "web01" }, ctx); // idempotent
  const a = store.get("lease-web01")!.data, b = store.get("lease-web02")!.data;
  assertEquals(a.ip, "10.210.0.2");
  assertEquals(b.ip, "10.210.0.3");
  assertEquals(a.bridge, "nox0");
  assert(a.mac !== b.mac);

  await network.methods.allocate.execute({ vm: "db01", ip: "10.210.0.50" }, ctx);
  assertEquals(store.get("lease-db01")!.data.ip, "10.210.0.50");
  await assertRejects(() => network.methods.allocate.execute({ vm: "db02", ip: "10.210.0.50" }, ctx), Error, "in use");
  await assertRejects(() => network.methods.allocate.execute({ vm: "db03", ip: "10.210.0.1" }, ctx), Error, "in use");
  await assertRejects(() => network.methods.allocate.execute({ vm: "db04", ip: "10.99.0.1" }, ctx), Error, "not a host");

  await network.methods.release.execute({ vm: "web01" }, ctx);
  await network.methods.allocate.execute({ vm: "web03" }, ctx);
  assertEquals(store.get("lease-web03")!.data.ip, "10.210.0.2", "released address is reused");
});

Deno.test("vm: launch plan wires disks, seed, NICs and taps", async () => {
  const plan = await buildPlan("web01", {
    vcpus: 4,
    memoryMb: 4096,
    disks: [{ path: "/var/lib/nox/volumes/web01-root.raw", readonly: false }],
    nics: [{ bridge: "nox0", mac: "02:aa:bb:cc:dd:ee", ip: "10.210.0.2", prefix: 24, gateway: "10.210.0.1" }],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd",
    dataDir: "/var/lib/nox",
  }, "web01-abc", "aarch64", { ch: "v52.0", fw: "ch-97eeb7b09" });
  const cmd = plan.command.join(" ");
  assert(cmd.includes("--cpus boot=4"));
  assert(cmd.includes("--memory size=4096M"));
  assert(cmd.includes("--firmware /opt/nox/firmware/ch-97eeb7b09/CLOUDHV_EFI.fd"), "aarch64 picks the EFI build");
  assertEquals(plan.command[0], "/opt/nox/cloud-hypervisor/v52.0/cloud-hypervisor");
  assert(cmd.includes("path=/var/lib/nox/volumes/web01-root.raw,id=disk0,image_type=raw,sparse=on,serial=web01-0"));
  assert(cmd.includes("path=/var/lib/nox/vms/web01/cloudinit.iso,id=seed,image_type=raw,readonly=on"));
  assert(cmd.includes(`tap=${plan.nics[0].tap},mac=02:aa:bb:cc:dd:ee,id=net0`));
  assert(plan.preStart.includes(`ip link set dev ${plan.nics[0].tap} master nox0`));
  assert(plan.postStop.includes(`ip link del dev ${plan.nics[0].tap}`));
  assertEquals(plan.guestNics[0].ip, "10.210.0.2");
  assertEquals(plan.hash.length, 64);
});

Deno.test("network: allocate before ensure fails clearly", async () => {
  const { ctx } = fakeCtx("lan", netGlobals);
  await assertRejects(() => network.methods.allocate.execute({ vm: "a" }, ctx), Error, "run `ensure` first");
});

Deno.test("vm: state derivation", () => {
  assertEquals(deriveState({ state: "running", autostart: true }, "Running"), "running");
  assertEquals(deriveState({ state: "running", autostart: true }, "Paused"), "paused");
  assertEquals(deriveState({ state: "running", autostart: true }, null), "starting");
  assertEquals(deriveState({ state: "failed", autostart: true }, null), "failed");
  assertEquals(deriveState({ state: "stopped", autostart: false }, null), "stopped");
});

Deno.test("host-only methods refuse to run off a KVM host", async () => {
  if (Deno.build.os === "linux") return;
  const { ctx } = fakeCtx("lan", netGlobals);
  await assertRejects(() => network.methods.ensure.execute({}, ctx), Error, "must run on a Linux KVM host");
});

Deno.test("vm: resize keeps disks, NICs and cloud-init from the saved spec", () => {
  const spec = {
    worker: "hv-1",
    vcpus: 2,
    memoryMb: 2048,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw" }],
    nics: [{ bridge: "nox0", mac: "02:00:00:00:00:01", ip: "10.210.0.2" }],
    cloudInit: { sshAuthorizedKeys: ["ssh-ed25519 AAAA test"] },
  };
  const r = resizedSpec(spec, { vcpus: 4 });
  assertEquals(r.vcpus, 4);
  assertEquals(r.memoryMb, 2048);
  assertEquals(r.disks[0].path, "/var/lib/nox/volumes/a-root.raw");
  assertEquals(r.nics[0].ip, "10.210.0.2");
  assertEquals(r.cloudInit.sshAuthorizedKeys, ["ssh-ed25519 AAAA test"]);
  assertEquals(r.worker, "hv-1");
  assertEquals(resizedSpec(spec, { memoryMb: 4096, vcpus: null }).vcpus, 2);
  assertThrows(() => resizedSpec({ ...spec, vcpus: 0 }, {}));
});

Deno.test("host: drift between recorded and observed VM state", () => {
  assert(!isDrift("running", "running"));
  assert(!isDrift("paused", "running"));
  assert(isDrift("running", "failed"));
  assert(isDrift("running", "absent"));
  assert(!isDrift("stopped", "stopped"));
  assert(!isDrift("created", "stopped"));
  assert(isDrift("stopped", "running"));
  assert(isDrift("created", "absent"));
  assert(!isDrift("absent", "absent"));
});

Deno.test("host: health issues", () => {
  const vmx = { chVersion: "v52.0", restartRequired: false, disks: [] as string[] };
  const base = {
    hostname: "h",
    kernel: "k",
    arch: "x86_64",
    cpus: 4,
    memoryBytes: 1,
    memoryAvailableBytes: 1,
    dataDir: "/var/lib/nox",
    storageDir: "/var/lib/nox",
    settings: {
      storageDir: "/var/lib/nox",
      cloudHypervisorVersion: "v52.0",
      firmwareTag: "ch-97eeb7b09",
      overcommit: { cpu: 1, memory: 1 },
      updatedAt: null,
    },
    storage: { fsType: "ext2/ext3", totalBytes: 100 * 2 ** 30, freeBytes: 50 * 2 ** 30, reflink: false },
    tools: {},
    missingTools: [],
    capabilities: {
      kvm: true,
      cloudHypervisor: { version: "52.0", binary: "/b", firmwarePath: "/f", firmware: true, usable: true },
    },
    components: {
      cloudHypervisor: { selected: "v52.0", latest: "v54.0", installed: ["v52.0"], updateAvailable: true },
      firmware: { selected: "ch-97eeb7b09", latest: "ch-97eeb7b09", installed: ["ch-97eeb7b09"], updateAvailable: false },
    },
    ready: true,
    worker: "h",
    vms: [],
    orphans: [],
    committed: { vcpus: 0, memoryMb: 0 },
    capacity: { vcpus: 4, memoryMb: 8192 },
    syncedAt: "",
  };
  assertEquals(healthIssues(base), []);
  const over = healthIssues({ ...base, committed: { vcpus: 6, memoryMb: 4096 }, settings: { ...base.settings, overcommit: { cpu: 1, memory: 1 } } });
  assertEquals(over, ["over its CPU allocation: 6 vCPUs committed, 4 allowed (1× 4 cores)"]);
  const bad = healthIssues({
    ...base,
    storage: { ...base.storage, freeBytes: 5 * 2 ** 30 },
    vms: [
      { name: "a", type: "t", state: "running", observedState: "failed", drift: true, vcpus: 1, memoryMb: 1, keys: null, ...vmx },
      {
        name: "c",
        type: "t",
        state: "running",
        observedState: "running",
        drift: false,
        vcpus: 1,
        memoryMb: 1,
        keys: { status: "error", lastError: "ssh exited 255" },
        ...vmx,
      },
      {
        name: "d",
        type: "t",
        state: "stopped",
        observedState: "stopped",
        drift: false,
        vcpus: 1,
        memoryMb: 1,
        keys: { status: "pending", lastError: null },
        ...vmx,
      },
    ],
    orphans: [{ name: "b", kind: "unit" }],
  });
  assertEquals(bad.length, 4);
  assert(bad[0].startsWith("low storage"));
  assert(bad[1].includes("VM a"));
  assertEquals(bad[2], "VM c: SSH keys not applied: ssh exited 255");
  assert(bad[3].includes("orphaned VM unit b"));
});

Deno.test("systemd: list finds per-VM drop-ins", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/nox-vm@web-1.service.d`);
    await Deno.mkdir(`${dir}/nox-net@lan.service.d`);
    await Deno.writeTextFile(`${dir}/nox-vm@.service`, "");
    assertEquals(await new SystemdSupervisor(denoRunner, dir).list(), ["web-1"]);
    assertEquals(await new SystemdSupervisor(denoRunner, `${dir}/missing`).list(), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("upgrade chains end at each type's version and keep valid arguments", async () => {
  const mods = await Promise.all(["./host.ts", "./image.ts", "./network.ts", "./volume.ts", "./cloud-hypervisor.ts", "./ssh-key.ts"].map((m) => import(m)));
  for (const { behavior: b } of mods) {
    const ups = b.upgrades as { toVersion: string; upgradeAttributes: (o: Record<string, unknown>) => Record<string, unknown> }[];
    assert(ups.length > 0, `${b.type} has no upgrades`);
    assertEquals(ups.at(-1)!.toVersion, b.version, b.type);
    const sorted = [...ups].sort((x, y) => x.toVersion.localeCompare(y.toVersion, undefined, { numeric: true }));
    assertEquals(ups.map((u) => u.toVersion), sorted.map((u) => u.toVersion), `${b.type} upgrades out of order`);
  }
  const host = mods[0].behavior;
  const up = (host.upgrades as { upgradeAttributes: (o: Record<string, unknown>) => Record<string, unknown> }[])
    .reduce((acc, u) => u.upgradeAttributes(acc), { worker: "hv-1", cloudHypervisorBinary: "/usr/bin/cloud-hypervisor" } as Record<string, unknown>);
  assertEquals(up, { worker: "hv-1" });
  host.globalArguments.parse(up);
});

Deno.test("artifacts: versions order numerically and latest is the newest pin", () => {
  assert(compareVersions("v54.0", "v52.0") > 0);
  assert(compareVersions("v51.10", "v51.2") > 0);
  assertEquals(compareVersions("v52.0", "v52"), 0);
  assertEquals(LATEST_CH_VERSION, Object.keys(CLOUD_HYPERVISOR).sort(compareVersions).at(-1));
  assert(CLOUD_HYPERVISOR[DEFAULT_CH_VERSION], "the default stays installable");
});

Deno.test("hostconfig: storage paths are vetted", () => {
  assertEquals(checkStorageDir("/srv/nox/"), "/srv/nox");
  assertEquals(checkStorageDir(" /mnt/fast-ssd/vms "), "/mnt/fast-ssd/vms");
  for (const bad of ["relative/dir", "/", "/etc", "/etc/nox", "/proc/1", "/srv/../etc", "/srv/a b", "/usr/local/vms", "/tmp"]) {
    assertThrows(() => checkStorageDir(bad), Error, undefined, bad);
  }
});

Deno.test("hostconfig: defaults without host.json, values from it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const d = await readHostConfig(dir);
    assertEquals(d, {
      storageDir: dir,
      cloudHypervisorVersion: DEFAULT_CH_VERSION,
      firmwareTag: DEFAULT_FW_TAG,
      overcommit: { cpu: 1, memory: 1 },
      updatedAt: null,
    });
    await writeHostConfig(dir, { ...d, storageDir: "/srv/nox", cloudHypervisorVersion: "v54.0" });
    const r = await readHostConfig(dir);
    assertEquals([r.storageDir, r.cloudHypervisorVersion, r.firmwareTag], ["/srv/nox", "v54.0", DEFAULT_FW_TAG]);
    assert(r.updatedAt);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vm: launch plan uses the host's selected build", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/srv/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const a = await buildPlan("a", g, "a-1", "x86_64", { ch: "v52.0", fw: DEFAULT_FW_TAG });
  const b = await buildPlan("a", g, "a-1", "x86_64", { ch: "v54.0", fw: DEFAULT_FW_TAG });
  assertEquals(b.command[0], "/opt/nox/cloud-hypervisor/v54.0/cloud-hypervisor");
  assertEquals([b.chVersion, b.firmwareTag], ["v54.0", DEFAULT_FW_TAG]);
  assert(a.hash !== b.hash, "a new build changes the config hash, so running VMs show restart required");
  const o = await buildPlan("a", { ...g, chBinary: "/usr/bin/cloud-hypervisor" }, "a-1", "x86_64", { ch: "v54.0", fw: DEFAULT_FW_TAG });
  assertEquals(o.chVersion, null);
});

Deno.test("vm: stop scripts press ACPI, flush disks, and stay out of the config hash", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/srv/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const a = await buildPlan("a", g, "a-1", "x86_64", sel);
  assert(a.gracefulStop.includes("'/opt/nox/cloud-hypervisor/v54.0/ch-remote' --api-socket '/var/lib/nox/vms/a/api.sock' power-button"));
  assert(a.gracefulStop.includes('-lt 60 ]'), "waits stopTimeoutSeconds");
  assertEquals(a.afterStop, "sync '/srv/nox/volumes/a-root.raw' 2>/dev/null || sync");
  const b = await buildPlan("a", { ...g, stopTimeoutSeconds: 120 }, "a-1", "x86_64", sel);
  assertEquals(a.hash, b.hash, "changing how stops work doesn't make running VMs restart");
  const unit = renderDropIn({
    name: "a",
    workDir: "/w",
    command: ["x"],
    preStart: "",
    postStop: "",
    gracefulStop: a.gracefulStop,
    afterStop: a.afterStop,
    autostart: true,
    stopTimeoutSeconds: 75,
  });
  assert(unit.includes("ExecStop=/w/stop.sh\nExecStopPost=/w/poststop.sh\nExecStopPost=/w/afterstop.sh\nTimeoutStopSec=75"));
  assert(!renderDropIn({ name: "a", workDir: "/w", command: ["x"], preStart: "", postStop: "", autostart: true, stopTimeoutSeconds: 30 })
    .includes("ExecStop="));
});

Deno.test("vm: every VM gets a vsock device and the nox-agent install, without the binary in user-data", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const p = await buildPlan("a", g, "a-1", "x86_64", { ch: "v54.0", fw: DEFAULT_FW_TAG });
  const cmd = p.command.join(" ");
  assert(cmd.includes("--vsock cid=3,socket=/var/lib/nox/vms/a/vsock.sock"));
  assert(p.preStart.includes("vsock.sock") && p.postStop.includes("vsock.sock"), "a stale socket is cleared");
  const ud = renderUserData(p.cloudInit);
  assert(ud.includes("/usr/local/lib/nox-agent/start"), "starts the agent through its launcher");
  assert(ud.includes("rolled back") && ud.includes("staged.sha256"), "the launcher applies staged updates and rolls back");
  assert(ud.length < 8000, "the binary is not inlined");
});

Deno.test("hostconfig: oversubscription ratios", async () => {
  assertEquals(checkRatio("cpu", 1.5), 1.5);
  assertEquals(checkRatio("cpu", 1.234), 1.23);
  assertThrows(() => checkRatio("cpu", 0.2));
  assertThrows(() => checkRatio("memory", 8));
  assertEquals(effectiveCapacity(8, 16 * 2 ** 30, { cpu: 1.5, memory: 0.9 }), { vcpus: 12, memoryMb: 14745 });
  const dir = await Deno.makeTempDir();
  try {
    // A host.json from before ratios existed reads with 1x.
    await Deno.writeTextFile(`${dir}/host.json`, JSON.stringify({ storageDir: "/srv/nox" }));
    assertEquals((await readHostConfig(dir)).overcommit, { cpu: 1, memory: 1 });
    const c = await readHostConfig(dir);
    await writeHostConfig(dir, { ...c, overcommit: { cpu: 2, memory: 1 } });
    assertEquals((await readHostConfig(dir)).overcommit, { cpu: 2, memory: 1 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("host: prune keeps the selection and whatever VM configs use", () => {
  const k = inUse({ ch: "v54.0", fw: "fw-b" }, [
    { chVersion: "v54.0", firmwareTag: "fw-b" },
    { chVersion: "v53.0", firmwareTag: "fw-b" }, // a VM whose re-apply failed
    {}, // config from before versions were recorded: the defaults
    { chVersion: null, firmwareTag: null }, // override binary/firmware: pins nothing
  ]);
  assertEquals([...k.ch].sort(), ["v52.0", "v53.0", "v54.0"]);
  assertEquals([...k.fw].sort(), [DEFAULT_FW_TAG, "fw-b"].sort());
  const empty = inUse({ ch: "v54.0", fw: "fw-b" }, []);
  assertEquals([...empty.ch], ["v54.0"]);
});

Deno.test("vm: the nox-agent install script's text isn't part of the config hash", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const a = await buildPlan("a", g, "a-1", "x86_64", sel);
  assert(renderUserData(a.cloudInit).includes("nox-agent"), "the seed still installs the agent");
  const b = await buildPlan("a", { ...g, cloudInit: { ...g.cloudInit, runcmd: ["echo hi"] } }, "a-1", "x86_64", sel);
  assert(a.hash !== b.hash, "other user-data still counts");
});

const OV = { name: "lab", domain: "lab.nox", subnet: "10.250.0.0/16", port: 51820, mtu: 1420, internet: true, nameservers: ["1.1.1.1"], dns: true };

Deno.test("overlay: subnets", () => {
  assertEquals(checkOverlaySubnet("10.250.0.0/16").prefix, 16);
  assertThrows(() => checkOverlaySubnet("10.250.0.0/30"));
  assertThrows(() => checkOverlaySubnet("10.250.0.5/16"), Error, "network address");
});

Deno.test("overlay: wireguard peers carry their VMs as /32s, no private key", () => {
  const c = renderWgConf(51820, [
    { worker: "b", publicKey: "PB", endpoint: "10.89.1.3:51820", ips: ["10.250.0.20", "10.250.0.9"] },
    { worker: "a", publicKey: "PA", endpoint: "10.89.1.2:51820", ips: [] },
  ]);
  assert(c.startsWith("ListenPort = 51820"));
  assert(!/PrivateKey/.test(c));
  assert(c.indexOf("PA") < c.indexOf("PB"), "peers in a stable order");
  assert(c.includes("AllowedIPs = 10.250.0.20/32, 10.250.0.9/32"));
  assert(!c.split("# a")[1].split("# b")[0].includes("AllowedIPs"), "a peer with no VMs gets no allowed-ips");
});

Deno.test("overlay: firewall denies traffic to VMs by default; internet toggles NAT", () => {
  const on = renderFirewall(OV);
  assert(on.includes('oifname "br-lab" ip daddr 10.250.0.0/16 ct state established,related accept'));
  assert(on.includes('counter drop comment "default deny"'));
  assert(on.includes("ip saddr 10.250.0.0/16 ip daddr != 10.250.0.0/16 masquerade"));
  const off = renderFirewall({ ...OV, internet: false });
  assert(!off.includes("masquerade") && off.includes('counter drop comment "internet off"'));
  assert(on.startsWith("# Managed") && on.includes("delete table inet nox_ov_lab"), "replaced atomically");
});

Deno.test("overlay: up script — anycast gateway, proxy ARP for isolated ports, local /32s", () => {
  const up = renderOverlayUp(OV, "/var/lib/nox/overlays/lab", "02:aa:bb:cc:dd:ee", ["10.250.0.11"]);
  assert(up.includes("ip addr replace 10.250.0.1/32 dev br-lab"));
  assert(up.includes("ip link set dev br-lab address 02:aa:bb:cc:dd:ee"));
  assert(up.includes("proxy_arp=1") && up.includes("proxy_arp_pvlan=1"));
  assert(up.includes("ip route replace 10.250.0.0/16 dev wg-lab"));
  assert(up.includes('keep="10.250.0.11/32"'));
  assert(up.includes("wg syncconf wg-lab"));
  assert(up.indexOf("nft -f") < up.indexOf("ip link add name br-lab"), "the firewall loads before the bridge exists");
});

Deno.test("overlay: wg dump handshake ages", () => {
  const now = 1_000_000_000_000;
  const dump = "priv\tpub\t51820\toff\nPB\t(none)\t10.89.1.3:51820\t10.250.0.20/32\t999999990\t1\t2\t25\nPC\t(none)\t(none)\t(none)\t0\t0\t0\t25\n";
  const a = parseWgDump(dump, now);
  assertEquals(a.get("PB"), 10);
  assertEquals(a.get("PC"), null);
});

Deno.test("vm: overlay NICs are isolated on the bridge and carry their MTU", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [{ bridge: "br-lab", mac: "02:00:00:00:00:01", ip: "10.250.0.11", prefix: 16, gateway: "10.250.0.1", mtu: 1420, isolated: true }],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const p = await buildPlan("a", g, "a-1", "x86_64", { ch: "v54.0", fw: DEFAULT_FW_TAG });
  assert(p.preStart.includes(`bridge link set dev ${p.nics[0].tap} isolated on`));
  const nc = JSON.parse(renderNetworkConfig(p.guestNics));
  assertEquals(nc.ethernets.eth0.mtu, 1420);
  assertEquals(nc.ethernets.eth0.addresses, ["10.250.0.11/16"]);
  const plain = await buildPlan("a", { ...g, nics: [{ ...g.nics[0], isolated: undefined, mtu: undefined }] }, "a-1", "x86_64", { ch: "v54.0", fw: DEFAULT_FW_TAG });
  assert(!plain.preStart.includes("isolated"), "local networks are unchanged");
});

Deno.test("overlay: DNS answers <vm>.<domain> and <vm> on the gateway only", () => {
  const h = renderHosts(OV, [{ vm: "web1", ip: "10.250.0.11" }, { vm: "db1", ip: "10.250.0.20" }]);
  assert(h.includes("10.250.0.1 gateway.lab.nox"));
  assert(h.includes("10.250.0.20 db1.lab.nox db1\n10.250.0.11 web1.lab.nox web1"), "sorted, FQDN and short name");
  const c = renderDnsmasq(OV, "/d", "/run/systemd/resolve/resolv.conf");
  for (const want of ["interface=br-lab", "bind-interfaces", "listen-address=10.250.0.1", "no-dhcp-interface=br-lab", "local=/lab.nox/", "addn-hosts=/d/hosts", "no-hosts"]) {
    assert(c.includes(want), want);
  }
  assert(!/dhcp-range/.test(c), "DNS only");
  const other = renderDnsmasq({ ...OV, domain: "corp.example" }, "/d", "/etc/resolv.conf");
  assert(other.includes("local=/corp.example/") && other.includes("domain=corp.example"), "the domain is configurable");
  const u = renderDnsUnit("lab", "/d");
  assert(u.includes("Requires=nox-overlay-lab.service") && u.includes("ExecReload=/bin/kill -HUP $MAINPID"));
});

Deno.test("overlay rules: parse and check", () => {
  assertEquals(parsePorts("tcp 80, 443"), { kind: "l4", proto: "tcp", ports: ["80", "443"] });
  assertEquals(parsePorts("UDP 53"), { kind: "l4", proto: "udp", ports: ["53"] });
  assertEquals(parsePorts("all"), { kind: "all" });
  assertThrows(() => parsePorts("tcp 70000"));
  assertThrows(() => parsePorts("tcp 90-80"));
  assertThrows(() => parsePorts("sctp 1"));
  assertEquals(checkRules([{ from: " Web ", to: "tag:db", ports: "TCP  5432" }])[0], { from: "web", to: "tag:db", ports: "tcp 5432" });
  assertThrows(() => checkRules([{ from: "any", to: "web", ports: "tcp 80" }, { from: "Bad Tag", to: "web", ports: "all" }]), Error, "rule 2");
});

Deno.test("overlay rules: compile to tag sets and accept lines", () => {
  const leases = [
    { vm: "web1", ip: "10.250.0.11", tags: ["web"] },
    { vm: "web2", ip: "10.250.0.12", tags: ["web", "cluster"] },
    { vm: "db1", ip: "10.250.0.20", tags: ["db", "cluster"] },
  ];
  const c = compileRules([
    { from: "web", to: "db", ports: "tcp 5432" },
    { from: "cluster", to: "cluster", ports: "all" },
    { from: "any", to: "vm:web1", ports: "icmp" },
    { from: "web", to: "vm:gone", ports: "all" },
    { from: "empty-tag", to: "web", ports: "udp 53" },
  ], leases, "10.250.0.0/16");
  assert(c.rules[0] === 'ip saddr @tag_web ip daddr @tag_db tcp dport { 5432 } accept comment "web -> db : tcp 5432"');
  assert(c.rules[1].startsWith("ip saddr @tag_cluster ip daddr @tag_cluster accept"));
  assert(c.rules[2].startsWith("ip saddr 10.250.0.0/16 ip daddr 10.250.0.11 meta l4proto icmp accept"));
  assert(c.rules[3].startsWith("# skipped (no such VM)"));
  const set = (n: string) => c.sets.find((x) => x.startsWith(`set ${n} `)) ?? "";
  assert(set("tag_web").includes("elements = { 10.250.0.11, 10.250.0.12 }"));
  assert(set("tag_cluster").includes("elements = { 10.250.0.12, 10.250.0.20 }"));
  assert(set("tag_empty_tag") !== "" && !set("tag_empty_tag").includes("elements"), "a tag no VM has is an empty set");
  const fw = renderFirewall(OV, c.rules, c.sets);
  assert(fw.indexOf("set tag_web") < fw.indexOf("chain forward"));
  assert(fw.indexOf("tcp dport { 5432 } accept") < fw.indexOf('counter drop comment "default deny"'), "rules come before the drop");
});
