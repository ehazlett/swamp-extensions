import { fakeCtx } from "./_lib/context_testing.ts";
import { LATEST_HELPER_VERSION } from "./_lib/helpers.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  behavior as network,
  renderNatJson,
  renderNft,
  resolveConfig,
} from "./network.ts";
import {
  behavior as ch,
  bridgeCarries,
  buildPlan,
  deriveState,
  incomingSpec,
  linkMaster,
  nestedRefusal,
  overlayId,
  renamedSpec,
  resizedSpec,
  rhizomeNic,
  sameBridge,
} from "./cloud-hypervisor.ts";
import { kvmPresent } from "../_lib/host/paths.ts";
import {
  ensureVmId,
  observeVm,
  readVmId,
  VM_ID_FILE,
  VM_ID_RE,
  type VmData,
  VmSchema,
} from "./_lib/vmstatus.ts";
import { ExportSchema, INCOMING_MARKER } from "./_lib/migrate.ts";
import { tapName } from "./_lib/ipam.ts";
import type { Runner } from "../_lib/host/exec.ts";
import type { Supervisor } from "./_lib/supervisor/types.ts";
import { renderNetworkConfig, renderUserData } from "./_lib/cloudinit.ts";
import {
  behavior as hostBehavior,
  checkVms,
  healthIssues,
  inUse,
  isDrift,
} from "./host.ts";
import {
  renderDropIn,
  renderLaunch,
  SystemdSupervisor,
} from "./_lib/supervisor/systemd.ts";
import { denoRunner } from "../_lib/host/exec.ts";
import {
  chComponent,
  CLOUD_HYPERVISOR,
  compareVersions,
  DEFAULT_CH_VERSION,
  DEFAULT_FW_TAG,
  FIRMWARE_RELEASES,
  LATEST_CH_VERSION,
} from "./_lib/artifacts.ts";
import {
  checkRatio,
  checkStorageDir,
  effectiveCapacity,
  readHostConfig,
  writeHostConfig,
} from "./_lib/hostconfig.ts";

const netGlobals = {
  bridge: "nox0",
  subnet: "10.210.0.0/24",
  nat: true,
  nameservers: ["1.1.1.1"],
  dataDir: "/var/lib/nox",
};

Deno.test("network: config resolution and rendering", () => {
  const c = resolveConfig("lan", netGlobals);
  assertEquals(c.gateway, "10.210.0.1");
  assertEquals(c.nftTable, "vm_lan");
  assertEquals(JSON.parse(renderNatJson(c)).address, "10.210.0.1/24");
  assertEquals(
    JSON.parse(renderNatJson(c)).nftFile,
    "/var/lib/nox/networks/lan/nat.nft",
  );
  const nft = renderNft(c);
  assert(
    nft.includes("ip saddr 10.210.0.0/24 ip daddr != 10.210.0.0/24 masquerade"),
  );
  assert(
    nft.includes("delete table ip vm_lan"),
    "replaces only its own table",
  );
  assertThrows(
    () => resolveConfig("lan", { ...netGlobals, gateway: "10.9.9.9" }),
    Error,
    "not inside",
  );
  assertEquals(
    JSON.parse(
      renderNatJson(resolveConfig("lan", { ...netGlobals, nat: false })),
    ).nat,
    false,
  );
});

Deno.test("network: allocate is idempotent, unique, and honours requests", async () => {
  const { ctx, store } = fakeCtx("lan", netGlobals);
  // allocate works from what `ensure` applied; seed that record.
  const c = resolveConfig("lan", netGlobals);
  store.set("network", {
    spec: "network",
    data: { ...c, unit: "u", active: true, leases: 0, syncedAt: "" },
  });
  await network.methods.allocate.execute({ vm: "web01" }, ctx);
  await network.methods.allocate.execute({ vm: "web02" }, ctx);
  await network.methods.allocate.execute({ vm: "web01" }, ctx); // idempotent
  const a = store.get("lease-web01")!.data, b = store.get("lease-web02")!.data;
  assertEquals(a.ip, "10.210.0.2");
  assertEquals(b.ip, "10.210.0.3");
  assertEquals(a.bridge, "vm0");
  assert(a.mac !== b.mac);

  await network.methods.allocate.execute(
    { vm: "db01", ip: "10.210.0.50" },
    ctx,
  );
  assertEquals(store.get("lease-db01")!.data.ip, "10.210.0.50");
  await assertRejects(
    () =>
      network.methods.allocate.execute({ vm: "db02", ip: "10.210.0.50" }, ctx),
    Error,
    "in use",
  );
  await assertRejects(
    () =>
      network.methods.allocate.execute({ vm: "db03", ip: "10.210.0.1" }, ctx),
    Error,
    "in use",
  );
  await assertRejects(
    () =>
      network.methods.allocate.execute({ vm: "db04", ip: "10.99.0.1" }, ctx),
    Error,
    "not a host",
  );

  await network.methods.release.execute({ vm: "web01" }, ctx);
  await network.methods.allocate.execute({ vm: "web03" }, ctx);
  assertEquals(
    store.get("lease-web03")!.data.ip,
    "10.210.0.2",
    "released address is reused",
  );
});

Deno.test("vm: launch plan wires disks, seed, NICs and taps", async () => {
  const plan = await buildPlan(
    "web01",
    {
      vcpus: 4,
      memoryMb: 4096,
      disks: [{ path: "/var/lib/nox/volumes/web01-root.raw", readonly: false }],
      nics: [{
        bridge: "nox0",
        mac: "02:aa:bb:cc:dd:ee",
        ip: "10.210.0.2",
        prefix: 24,
        gateway: "10.210.0.1",
      }],
      cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
      autostart: true,
      nested: false,
      stopTimeoutSeconds: 60,
      supervisor: "systemd",
      dataDir: "/var/lib/nox",
    },
    "web01-abc",
    "aarch64",
    { ch: "v52.0", fw: "ch-97eeb7b09" },
  );
  const cmd = plan.command.join(" ");
  assert(cmd.includes("--cpus boot=4"));
  assert(cmd.includes("--memory size=4096M"));
  assert(
    cmd.includes("--firmware /opt/vm/firmware/ch-97eeb7b09/CLOUDHV_EFI.fd"),
    "aarch64 picks the EFI build",
  );
  assertEquals(
    plan.command[0],
    "/opt/vm/cloud-hypervisor/v52.0/cloud-hypervisor",
  );
  assert(
    cmd.includes(
      "path=/var/lib/nox/volumes/web01-root.raw,id=disk0,image_type=raw,sparse=on,serial=web01-0",
    ),
  );
  assert(
    cmd.includes(
      "path=/var/lib/nox/vms/web01/cloudinit.iso,id=seed,image_type=raw,readonly=on",
    ),
  );
  assert(cmd.includes(`tap=${plan.nics[0].tap},mac=02:aa:bb:cc:dd:ee,id=net0`));
  assertEquals(plan.launch.nics, [{
    tap: plan.nics[0].tap,
    bridge: "nox0",
    isolated: false,
  }]);
  assertEquals(plan.guestNics[0].ip, "10.210.0.2");
  assertEquals(plan.hash.length, 64);
});

Deno.test("network: allocate before ensure fails clearly", async () => {
  const { ctx } = fakeCtx("lan", netGlobals);
  await assertRejects(
    () => network.methods.allocate.execute({ vm: "a" }, ctx),
    Error,
    "run `ensure` first",
  );
});

Deno.test("vm: state derivation", () => {
  assertEquals(
    deriveState({ state: "running", autostart: true }, "Running"),
    "running",
  );
  assertEquals(
    deriveState({ state: "running", autostart: true }, "Paused"),
    "paused",
  );
  assertEquals(
    deriveState({ state: "running", autostart: true }, null),
    "starting",
  );
  assertEquals(
    deriveState({ state: "failed", autostart: true }, null),
    "failed",
  );
  assertEquals(
    deriveState({ state: "stopped", autostart: false }, null),
    "stopped",
  );
});

Deno.test("host-only methods refuse to run off a KVM host", async () => {
  if (Deno.build.os === "linux") return;
  const { ctx } = fakeCtx("lan", netGlobals);
  await assertRejects(
    () => network.methods.ensure.execute({}, ctx),
    Error,
    "must run on a Linux KVM host",
  );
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
  // Nested virt: set when given, kept when omitted.
  assertEquals(resizedSpec(spec, { nested: "on" }).nested, true);
  assertEquals(
    resizedSpec({ ...spec, nested: true }, { vcpus: 4, nested: "" }).nested,
    true,
  );
  assertEquals(
    resizedSpec({ ...spec, nested: true }, { nested: "off" }).nested,
    false,
  );
  assertThrows(() => resizedSpec({ ...spec, vcpus: 0 }, {}));
});

Deno.test("vm: nested survives spec.json, so resize and reapply keep it", () => {
  const spec = {
    worker: "hv-1",
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw" }],
    nics: [],
    nested: true,
  };
  // What applyConfig writes to spec.json, read back as resize/reapply read it.
  const saved = JSON.parse(JSON.stringify(resizedSpec(spec, {})));
  assertEquals(saved.nested, true);
  assertEquals(resizedSpec(saved, { vcpus: 8, memoryMb: 8192 }).nested, true);
  assertEquals(resizedSpec(saved, { nested: null }).nested, true);
  // Without the field (VMs saved before it existed), it is off.
  const { nested: _, ...old } = spec;
  assertEquals(resizedSpec(old, {}).nested, false);
});

Deno.test("vm: nested is refused on aarch64 and on a host whose KVM has nested off", () => {
  assertEquals(nestedRefusal("x86_64", true), null);
  const off = nestedRefusal("x86_64", false);
  assert(off?.includes("nested=N"), off ?? "");
  assert(off?.includes("capabilities.nested"), off ?? "");
  // aarch64 is refused whatever its KVM reports.
  for (const hostNested of [true, false]) {
    const arm = nestedRefusal("aarch64", hostNested);
    assert(arm?.includes("x86_64 only"), arm ?? "");
  }
});

Deno.test("vm: a rename moves the root disk, names the leases and the hostname; a custom hostname and other disks stay", () => {
  const spec = {
    worker: "hv-1",
    disks: [{ path: "/var/lib/nox/volumes/web-root.raw" }, {
      path: "/srv/scratch.raw",
    }],
    nics: [
      {
        bridge: "rz-lab",
        mac: "02:00:00:00:00:01",
        ip: "10.250.0.8",
        name: "web",
        network: "lab",
      },
      { bridge: "nox0", mac: "02:00:00:00:00:02", ip: "10.210.0.2", vm: "web" },
    ],
    cloudInit: { sshAuthorizedKeys: [], hostname: "web" },
  };
  const r = renamedSpec(spec, "web", "shop", [{
    from: "/var/lib/nox/volumes/web-root.raw",
    to: "/var/lib/nox/volumes/shop-root.raw",
  }]);
  assertEquals(r.disks.map((d) => d.path), [
    "/var/lib/nox/volumes/shop-root.raw",
    "/srv/scratch.raw",
  ]);
  assertEquals([r.nics[0].name, r.nics[1].vm, r.nics[0].mac, r.nics[1].ip], [
    "shop",
    "shop",
    "02:00:00:00:00:01",
    "10.210.0.2",
  ]);
  assertEquals(r.cloudInit.hostname, undefined);
  assertEquals(
    renamedSpec({ ...spec, cloudInit: { hostname: "www" } }, "web", "shop", [])
      .cloudInit.hostname,
    "www",
  );
});

Deno.test("network: rename moves a VM's lease (address and MAC kept); again is a no-op", async () => {
  const store = new Map<string, Record<string, unknown>>([["lease-web", {
    network: "lan",
    vm: "web",
    ip: "10.210.0.2",
    mac: "02:00:00:00:00:09",
  }]]);
  const ctx = {
    globalArgs: {},
    definition: { name: "lan-hv1" },
    logger: { info() {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(n, d)).then(() => ({ name: n })),
    deleteResource: (n: string) => Promise.resolve(void store.delete(n)),
  };
  // deno-lint-ignore no-explicit-any
  const rename = (a: any) => network.methods.rename.execute(a, ctx as any);
  await rename({ vm: "web", to: "shop" });
  assertEquals([...store.keys()], ["lease-shop"]);
  assertEquals(store.get("lease-shop"), {
    network: "lan",
    vm: "shop",
    ip: "10.210.0.2",
    mac: "02:00:00:00:00:09",
  });
  await rename({ vm: "web", to: "shop" });
  await assertRejects(
    () => rename({ vm: "nope", to: "other" }),
    Error,
    "nope has no lease",
  );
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
  const vmx = {
    chVersion: "v52.0",
    restartRequired: false,
    disks: [] as string[],
  };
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
      helperVersion: LATEST_HELPER_VERSION,
      helperSource: null,
      helperChecksums: null,
      helperCaCert: null,
      overcommit: { cpu: 1, memory: 1 },
      updatedAt: null,
    },
    storage: {
      fsType: "ext2/ext3",
      totalBytes: 100 * 2 ** 30,
      freeBytes: 50 * 2 ** 30,
      reflink: false,
    },
    tools: {},
    missingTools: [],
    capabilities: {
      kvm: true,
      cloudHypervisor: {
        version: "52.0",
        binary: "/b",
        firmwarePath: "/f",
        firmware: true,
        usable: true,
      },
    },
    components: {
      cloudHypervisor: {
        selected: "v52.0",
        latest: "v54.0",
        installed: ["v52.0"],
        updateAvailable: true,
      },
      firmware: {
        selected: "ch-97eeb7b09",
        latest: "ch-97eeb7b09",
        installed: ["ch-97eeb7b09"],
        updateAvailable: false,
      },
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
  const over = healthIssues({
    ...base,
    committed: { vcpus: 6, memoryMb: 4096 },
    settings: { ...base.settings, overcommit: { cpu: 1, memory: 1 } },
  });
  assertEquals(over, [
    "over its CPU allocation: 6 vCPUs committed, 4 allowed (1× 4 cores)",
  ]);
  const bad = healthIssues({
    ...base,
    storage: { ...base.storage, freeBytes: 5 * 2 ** 30 },
    vms: [
      {
        name: "a",
        type: "t",
        state: "running",
        observedState: "failed",
        drift: true,
        vcpus: 1,
        memoryMb: 1,
        keys: null,
        ...vmx,
      },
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

  // The kernel gate: the selected version on a kernel too old for it is one
  // issue; a held-back newer pin alone is none (the host runs a supported version).
  const gate = { version: "v55.0", minKernel: "6.8", kernel: "6.1.0-28-amd64" };
  const withCh = (extra: Record<string, unknown>) => ({
    ...base,
    components: {
      ...base.components,
      cloudHypervisor: { ...base.components.cloudHypervisor, ...extra },
    },
  });
  assertEquals(healthIssues(withCh({ unsupported: gate })), [
    "cloud-hypervisor v55.0 needs host kernel 6.8 or newer; this host runs 6.1.0-28-amd64",
  ]);
  assertEquals(
    healthIssues(withCh({ heldBack: gate, unsupported: gate })).length,
    1,
  );
  assertEquals(healthIssues(withCh({ heldBack: gate })), []);

  // Host data parses with and without heldBack/unsupported.
  const schema = hostBehavior.resources.host.schema;
  const health = { ok: true, issues: [] as string[] };
  schema.parse({ ...base, health });
  const both = schema.parse({
    ...withCh({ heldBack: gate, unsupported: gate }),
    health,
  });
  assertEquals(both.components.cloudHypervisor.heldBack, gate);
  assertEquals(both.components.cloudHypervisor.unsupported, gate);
  assertThrows(() =>
    schema.parse({ ...withCh({ heldBack: { version: "v55.0" } }), health })
  );
});

Deno.test("systemd: list finds per-VM drop-ins", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/nox-vm@web-1.service.d`);
    await Deno.mkdir(`${dir}/nox-net@lan.service.d`);
    await Deno.writeTextFile(`${dir}/nox-vm@.service`, "");
    assertEquals(await new SystemdSupervisor(denoRunner, dir).list(), [
      "web-1",
    ]);
    assertEquals(
      await new SystemdSupervisor(denoRunner, `${dir}/missing`).list(),
      [],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("all types support adoption and have complete upgrade chains", async () => {
  const mods = await Promise.all(
    [
      "./host.ts",
      "./image.ts",
      "./network.ts",
      "./volume-local.ts",
      "./cloud-hypervisor.ts",
      "./ssh-key.ts",
    ].map((m) => import(m)),
  );
  for (const { behavior: b } of mods) {
    const { adopt } = b.methods;
    const records = [{ spec: "example", name: "first", attributes: { id: 1 } }];
    assertEquals(adopt.arguments.parse({ records }), { records });
    assert(
      !adopt.arguments.safeParse({ records: [{ name: "missing-spec" }] })
        .success,
    );
    const { ctx, store } = fakeCtx("new", {});
    assertEquals(await adopt.execute({ records }, ctx), {
      dataHandles: [{ name: "first" }],
    });
    assertEquals(store.get("first"), { spec: "example", data: { id: 1 } });
    const ups = b.upgrades as {
      toVersion: string;
      upgradeAttributes: (
        o: Record<string, unknown>,
      ) => Record<string, unknown>;
    }[];
    assert(ups.length > 0, `${b.type} has no upgrades`);
    assertEquals(ups.at(-1)!.toVersion, b.version, b.type);
    const sorted = [...ups].sort((x, y) =>
      x.toVersion.localeCompare(y.toVersion, undefined, { numeric: true })
    );
    assertEquals(
      ups.map((u) => u.toVersion),
      sorted.map((u) => u.toVersion),
      `${b.type} upgrades out of order`,
    );
  }
  const host = mods[0].behavior;
  const up = (host.upgrades as {
    upgradeAttributes: (
      o: Record<string, unknown>,
    ) => Record<string, unknown>;
  }[])
    .reduce(
      (acc, u) => u.upgradeAttributes(acc),
      {
        worker: "hv-1",
        cloudHypervisorBinary: "/usr/bin/cloud-hypervisor",
      } as Record<string, unknown>,
    );
  assertEquals(up, { worker: "hv-1" });
  host.globalArguments.parse(up);
});

Deno.test("artifacts: versions order numerically and latest is the newest pin", () => {
  assert(compareVersions("v54.0", "v52.0") > 0);
  assert(compareVersions("v51.10", "v51.2") > 0);
  assertEquals(compareVersions("v52.0", "v52"), 0);
  assertEquals(
    LATEST_CH_VERSION,
    Object.keys(CLOUD_HYPERVISOR).sort(compareVersions).at(-1),
  );
  assert(CLOUD_HYPERVISOR[DEFAULT_CH_VERSION], "the default stays installable");
});

Deno.test("artifacts: v55.0 is pinned and the newest; the default and older pins stay", () => {
  const base =
    "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v55.0/";
  const v55 = CLOUD_HYPERVISOR["v55.0"];
  assertEquals(
    [v55.x86_64.vmm, v55.x86_64.remote, v55.aarch64.vmm, v55.aarch64.remote],
    [
      {
        url: `${base}cloud-hypervisor-static`,
        sha256:
          "ce7133bf535ed5a4e2a63ea1f26025445a5b1241f73ddfb81ff2fbcb2e803a59",
      },
      {
        url: `${base}ch-remote-static`,
        sha256:
          "2a77651c6a628a5a0edf9ec07b79a2996104577662489ec670ae65511f17ba69",
      },
      {
        url: `${base}cloud-hypervisor-static-aarch64`,
        sha256:
          "446de7552dacc83bc86d1137e7ffa7c2d204cdda4850eac4f2d2666d63c0f697",
      },
      {
        url: `${base}ch-remote-static-aarch64`,
        sha256:
          "b637ca7ecba7e1cbe020926a1137504ad59ff7936f005fe593a9d0353e8583fb",
      },
    ],
  );
  assertEquals(LATEST_CH_VERSION, "v55.0");
  assertEquals(DEFAULT_CH_VERSION, "v52.0");
  assertEquals(Object.keys(CLOUD_HYPERVISOR).sort(compareVersions), [
    "v52.0",
    "v54.0",
    "v55.0",
  ]);
  assertEquals(Object.keys(FIRMWARE_RELEASES), ["ch-97eeb7b09"]);
});

Deno.test("artifacts: chComponent gates v55.0 on a 6.8+ kernel and never downgrades", () => {
  // Two-digit minors and 10.x fail a float or string comparison of major.minor.
  const newEnough = [
    "10.0.0",
    "7.0.0-42-generic",
    "6.12.48+deb13-amd64",
    "6.10.3-amd64",
    "6.9.0",
    "6.8.0-151-generic",
  ];
  for (const kernel of newEnough) {
    for (const selected of ["v52.0", "v54.0", "v55.0"]) {
      assertEquals(
        chComponent(kernel, selected),
        {
          latest: "v55.0",
          target: "v55.0",
          updateAvailable: selected !== "v55.0",
        },
        `${kernel} with ${selected}`,
      );
    }
  }
  const tooOld = ["6.7.12-amd64", "6.1.0-28-amd64", "", "garbage", "6", "6.x"];
  for (const kernel of tooOld) {
    const heldBack = { version: "v55.0", minKernel: "6.8", kernel };
    assertEquals(chComponent(kernel, "v54.0"), {
      latest: "v54.0",
      target: "v54.0",
      updateAvailable: false,
      heldBack,
    }, `${kernel} with v54.0`);
    assertEquals(chComponent(kernel, "v52.0"), {
      latest: "v54.0",
      target: "v54.0",
      updateAvailable: true,
      heldBack,
    }, `${kernel} with v52.0`);
    assertEquals(chComponent(kernel, "v55.0"), {
      latest: "v54.0",
      target: "v55.0",
      updateAvailable: false,
      heldBack,
      unsupported: heldBack,
    }, `${kernel} with v55.0`);
  }
});

Deno.test("hostconfig: storage paths are vetted", () => {
  assertEquals(checkStorageDir("/srv/nox/"), "/srv/nox");
  assertEquals(checkStorageDir(" /mnt/fast-ssd/vms "), "/mnt/fast-ssd/vms");
  for (
    const bad of [
      "relative/dir",
      "/",
      "/etc",
      "/etc/nox",
      "/proc/1",
      "/srv/../etc",
      "/srv/a b",
      "/usr/local/vms",
      "/tmp",
    ]
  ) {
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
      helperVersion: LATEST_HELPER_VERSION,
      helperSource: null,
      helperChecksums: null,
      helperCaCert: null,
      overcommit: { cpu: 1, memory: 1 },
      updatedAt: null,
    });
    await writeHostConfig(dir, {
      ...d,
      storageDir: "/srv/nox",
      cloudHypervisorVersion: "v54.0",
    });
    const r = await readHostConfig(dir);
    assertEquals([r.storageDir, r.cloudHypervisorVersion, r.firmwareTag], [
      "/srv/nox",
      "v54.0",
      DEFAULT_FW_TAG,
    ]);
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
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const a = await buildPlan("a", g, "a-1", "x86_64", {
    ch: "v52.0",
    fw: DEFAULT_FW_TAG,
  });
  const b = await buildPlan("a", g, "a-1", "x86_64", {
    ch: "v54.0",
    fw: DEFAULT_FW_TAG,
  });
  assertEquals(
    b.command[0],
    "/opt/vm/cloud-hypervisor/v54.0/cloud-hypervisor",
  );
  assertEquals([b.chVersion, b.firmwareTag], ["v54.0", DEFAULT_FW_TAG]);
  assert(
    a.hash !== b.hash,
    "a new build changes the config hash, so running VMs show restart required",
  );
  const o = await buildPlan(
    "a",
    { ...g, chBinary: "/usr/bin/cloud-hypervisor" },
    "a-1",
    "x86_64",
    { ch: "v54.0", fw: DEFAULT_FW_TAG },
  );
  assertEquals(o.chVersion, null);
  // Nested virt adds nested=on to --cpus (and so changes the hash); off leaves the command as it was.
  const n = await buildPlan("a", { ...g, nested: true }, "a-1", "x86_64", {
    ch: "v54.0",
    fw: DEFAULT_FW_TAG,
  });
  assertEquals(
    n.command[n.command.indexOf("--cpus") + 1],
    `boot=${g.vcpus},nested=on`,
  );
  assertEquals(b.command[b.command.indexOf("--cpus") + 1], `boot=${g.vcpus}`);
  assert(n.hash !== b.hash);
  // v55.0 launches its own binary, with none of the options v55.0 removed.
  const v55 = await buildPlan("a", g, "a-1", "x86_64", {
    ch: "v55.0",
    fw: DEFAULT_FW_TAG,
  });
  assertEquals(
    v55.command[0],
    "/opt/vm/cloud-hypervisor/v55.0/cloud-hypervisor",
  );
  assertEquals(v55.chVersion, "v55.0");
  assert(!v55.command.includes("--platform"), v55.command.join(" "));
  const memory = v55.command[v55.command.indexOf("--memory") + 1] ?? "";
  assert(!/(^|,)file=/.test(memory), memory);
  assert(!v55.command.some((a) => a.includes("virtio_id")));
});

Deno.test("vm: stop scripts press ACPI, flush disks, and stay out of the config hash", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/srv/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const a = await buildPlan("a", g, "a-1", "x86_64", sel);
  assertEquals([
    a.launch.apiSocket,
    a.launch.stopTimeoutSeconds,
    a.launch.disks,
  ], ["/var/lib/nox/vms/a/api.sock", 60, ["/srv/nox/volumes/a-root.raw"]]);
  const b = await buildPlan(
    "a",
    { ...g, stopTimeoutSeconds: 120 },
    "a-1",
    "x86_64",
    sel,
  );
  assertEquals(
    a.hash,
    b.hash,
    "changing how stops work doesn't make running VMs restart",
  );
  const unit = renderDropIn({
    name: "a",
    workDir: "/w",
    command: ["x"],
    launch: a.launch,
    autostart: true,
    stopTimeoutSeconds: 75,
  }, "/h");
  assert(
    unit.includes(
      "ExecStop=/h vm stop /w/launch.json\nExecStopPost=/h vm poststop /w/launch.json\nExecStopPost=/h vm afterstop /w/launch.json\nTimeoutStopSec=75",
    ),
  );
});

Deno.test("vm: every VM gets a vsock device and the nox-agent install, without the binary in user-data", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const p = await buildPlan("a", g, "a-1", "x86_64", {
    ch: "v54.0",
    fw: DEFAULT_FW_TAG,
  });
  const cmd = p.command.join(" ");
  assert(cmd.includes("--vsock cid=3,socket=/var/lib/nox/vms/a/vsock.sock"));
  assertEquals(
    p.launch.vsockSocket,
    "/var/lib/nox/vms/a/vsock.sock",
    "nox-host clears a stale socket",
  );
  const ud = renderUserData(p.cloudInit);
  assert(
    ud.includes("exec /usr/local/bin/nox-agent install"),
    "the agent sets up its own service",
  );
  const { NOX_AGENT_SETUP } = await import("./_lib/cloudinit.ts");
  assert(
    !NOX_AGENT_SETUP.includes("systemctl") &&
      !NOX_AGENT_SETUP.includes("rc-update"),
    "no service setup in the snippet",
  );
  assert(ud.length < 8000, "the binary is not inlined");
});

Deno.test("hostconfig: oversubscription ratios", async () => {
  assertEquals(checkRatio("cpu", 1.5), 1.5);
  assertEquals(checkRatio("cpu", 1.234), 1.23);
  assertThrows(() => checkRatio("cpu", 0.2));
  assertThrows(() => checkRatio("memory", 8));
  assertEquals(effectiveCapacity(8, 16 * 2 ** 30, { cpu: 1.5, memory: 0.9 }), {
    vcpus: 12,
    memoryMb: 14745,
  });
  const dir = await Deno.makeTempDir();
  try {
    // A host.json from before ratios existed reads with 1x.
    await Deno.writeTextFile(
      `${dir}/host.json`,
      JSON.stringify({ storageDir: "/srv/nox" }),
    );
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
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const a = await buildPlan("a", g, "a-1", "x86_64", sel);
  assert(
    renderUserData(a.cloudInit).includes("nox-agent"),
    "the seed still installs the agent",
  );
  const b = await buildPlan(
    "a",
    { ...g, cloudInit: { ...g.cloudInit, runcmd: ["echo hi"] } },
    "a-1",
    "x86_64",
    sel,
  );
  assert(a.hash !== b.hash, "other user-data still counts");
});

Deno.test("vm: isolated NICs (e.g. on an overlay network) carry their MTU and isolate the bridge port", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [{
      bridge: "rz-lab",
      mac: "02:00:00:00:00:01",
      ip: "10.250.0.11",
      prefix: 16,
      gateway: "10.250.0.1",
      mtu: 1420,
      isolated: true,
    }],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const p = await buildPlan("a", g, "a-1", "x86_64", {
    ch: "v54.0",
    fw: DEFAULT_FW_TAG,
  });
  assertEquals(p.launch.nics[0].isolated, true);
  const nc = JSON.parse(renderNetworkConfig(p.guestNics));
  assertEquals(nc.ethernets.eth0.mtu, 1420);
  assertEquals(nc.ethernets.eth0.addresses, ["10.250.0.11/16"]);
  const plain = await buildPlan(
    "a",
    { ...g, nics: [{ ...g.nics[0], isolated: undefined, mtu: undefined }] },
    "a-1",
    "x86_64",
    { ch: "v54.0", fw: DEFAULT_FW_TAG },
  );
  assertEquals(
    plain.launch.nics[0].isolated,
    false,
    "local networks are unchanged",
  );
});

Deno.test("network: the gateway's MAC is the same on every host with that subnet (VMs that migrate keep their ARP entry)", async () => {
  const { gatewayMac, resolveConfig } = await import("./network.ts");
  const a = resolveConfig("lan-hv1", {
    bridge: "nox0",
    subnet: "10.210.0.0/24",
    nat: true,
    nameservers: [],
    dataDir: "/var/lib/nox",
  });
  const b = resolveConfig("lan-hv2", {
    bridge: "nox0",
    subnet: "10.210.0.0/24",
    nat: true,
    nameservers: [],
    dataDir: "/var/lib/nox",
  });
  assertEquals(await gatewayMac(a), await gatewayMac(b));
  assertEquals(
    JSON.parse(renderNatJson(a, await gatewayMac(a))).mac,
    await gatewayMac(a),
  );
  const other = resolveConfig("lab-hv1", {
    bridge: "nox1",
    subnet: "10.211.0.0/24",
    nat: true,
    nameservers: [],
    dataDir: "/var/lib/nox",
  });
  assert((await gatewayMac(other)) !== (await gatewayMac(a)));
});

Deno.test("vm: units call nox-host with launch.json", async () => {
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/srv/nox/volumes/a-root.raw", readonly: false }],
    nics: [{
      bridge: "rz-x-8x0pr6c",
      mac: "02:00:00:00:00:01",
      ip: "10.251.0.2",
      prefix: 20,
      isolated: true,
    }],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  } as unknown as Parameters<typeof buildPlan>[1];
  const a = await buildPlan("a", g, "a-1", "x86_64", sel);
  assertEquals(a.launch.nics.length, 1);
  assertEquals({ ...a.launch.nics[0], tap: "" }, {
    tap: "",
    bridge: "rz-x-8x0pr6c",
    isolated: true,
  });
  assertEquals(a.launch.disks, ["/srv/nox/volumes/a-root.raw"]);
  assertEquals(a.launch.stopTimeoutSeconds, 60);
  const spec = {
    name: "a",
    workDir: "/w",
    command: a.command,
    launch: a.launch,
    autostart: true,
    stopTimeoutSeconds: 75,
  };
  const viaHost = renderDropIn(spec, "/opt/nox/nox-host/nox-host");
  for (
    const step of [
      "ExecStartPre=/opt/nox/nox-host/nox-host vm prestart /w/launch.json",
      "ExecStart=/opt/nox/nox-host/nox-host vm run /w/launch.json",
      "ExecStop=/opt/nox/nox-host/nox-host vm stop /w/launch.json",
      "ExecStopPost=/opt/nox/nox-host/nox-host vm poststop /w/launch.json",
      "ExecStopPost=/opt/nox/nox-host/nox-host vm afterstop /w/launch.json",
      "TimeoutStopSec=75",
    ]
  ) {
    assert(viaHost.includes(step), step);
  }
  const l = JSON.parse(renderLaunch(spec));
  assertEquals([
    l.version,
    l.name,
    l.command[0],
    l.apiSocket,
    l.nics[0].bridge,
    l.stopTimeoutSeconds,
  ], [1, "a", a.command[0], a.apiSocket, "rz-x-8x0pr6c", 60]);
  // The hash still covers the old scripts' text (frozen), so VMs launched with them aren't marked "restart required".
  const { legacyStepText } = await import("./cloud-hypervisor.ts");
  const legacy = legacyStepText(
    a.apiSocket,
    a.launch.vsockSocket,
    a.nics,
    new Set([a.nics[0].tap]),
  );
  assert(
    legacy.preStart.includes(
      `bridge link set dev ${a.nics[0].tap} isolated on`,
    ),
  );
  assertEquals((await buildPlan("a", g, "a-1", "x86_64", sel)).hash, a.hash);
});

Deno.test("nox-host: hostCan reads caps; requireHost refuses a host without it (missing, phase 0, or without the area)", async () => {
  const { hostCan, requireHost } = await import("./_lib/migrate.ts");
  const dir = await Deno.makeTempDir();
  const bin = `${dir}/nox-host`;
  const fake = (caps: { code: number; stdout: string }) =>
    ({
      run: () => Promise.resolve({ ...caps, stderr: "" }),
    }) as unknown as typeof denoRunner;
  const vm = ["prestart", "run", "stop", "poststop", "afterstop"];
  const all = fake({ code: 0, stdout: JSON.stringify({ areas: { vm } }) });
  assertEquals(await hostCan(all, "vm", vm, bin), false, "not installed");
  await assertRejects(
    () => requireHost(all, "vm", vm, bin),
    Error,
    "missing here or too old",
  );
  await Deno.writeTextFile(bin, "");
  assertEquals(await hostCan(all, "vm", vm, bin), true);
  await requireHost(all, "vm", vm, bin);
  assertEquals(
    await hostCan(fake({ code: 2, stdout: "" }), "vm", vm, bin),
    false,
    "phase 0 has no caps",
  );
  assertEquals(
    await hostCan(
      fake({ code: 0, stdout: JSON.stringify({ areas: { net: ["up"] } }) }),
      "vm",
      vm,
      bin,
    ),
    false,
  );
  assertEquals(
    await hostCan(fake({ code: 0, stdout: "not json" }), "vm", vm, bin),
    false,
  );
  await Deno.remove(dir, { recursive: true });
});

Deno.test("network: nat.json, and the unit calls nox-host nat with it", async () => {
  const { gatewayMac, renderNatJson } = await import("./network.ts");
  const { renderNetDropIn } = await import("./_lib/netunit.ts");
  const c = resolveConfig("lan-hv1", netGlobals);
  const mac = await gatewayMac(c);
  const j = JSON.parse(renderNatJson(c, mac));
  assertEquals(j, {
    version: 1,
    name: "lan-hv1",
    bridge: "vm0",
    mac,
    address: "10.210.0.1/24",
    nat: true,
    nftFile: "/var/lib/nox/networks/lan-hv1/nat.nft",
    nftTable: "vm_lan_hv1",
  });
  assert(renderNft(c).includes(`table ip ${j.nftTable} {`));
  const viaHost = renderNetDropIn(c.dir, "/opt/nox/nox-host/nox-host");
  assert(
    viaHost.includes(
      "ExecStart=/opt/nox/nox-host/nox-host nat up /var/lib/nox/networks/lan-hv1/nat.json",
    ),
  );
  assert(
    viaHost.includes(
      "ExecStop=/opt/nox/nox-host/nox-host nat down /var/lib/nox/networks/lan-hv1/nat.json",
    ),
  );
});

Deno.test("host: units still on the old scripts are listed", async () => {
  const { unitsOnScripts } = await import("./host.ts");
  const dir = await Deno.makeTempDir();
  const w = async (p: string, t: string) => {
    await Deno.mkdir(`${dir}/${p}`.replace(/\/[^/]+$/, ""), {
      recursive: true,
    });
    await Deno.writeTextFile(`${dir}/${p}`, t);
  };
  await w(
    "nox-vm@old.service.d/10-launch.conf",
    "[Service]\nExecStart=/var/lib/nox/vms/old/run.sh\n",
  );
  await w(
    "nox-vm@new.service.d/10-launch.conf",
    "[Service]\nExecStart=/opt/nox/nox-host/nox-host vm run /var/lib/nox/vms/new/launch.json\n",
  );
  await w(
    "nox-net@lan-a.service.d/10-scripts.conf",
    "[Service]\nExecStart=/var/lib/nox/networks/lan-a/up.sh\n",
  );
  await w(
    "nox-net@lan-b.service.d/10-scripts.conf",
    "[Service]\nExecStart=/opt/nox/nox-host/nox-host nat up /x/nat.json\n",
  );
  await w(
    "rhizome-lab.service",
    "[Service]\nExecStart=/var/lib/rhizome/lab/up.sh\n",
  );
  await w(
    "rhizome-apps.service",
    "[Service]\nExecStart=/opt/nox/nox-host/nox-host net up /x/network.json\n",
  );
  await w(
    "rhizome-lab-dns.service",
    "[Service]\nExecStart=/usr/sbin/dnsmasq\n",
  );
  assertEquals(await unitsOnScripts(dir), [
    "nox-net@lan-a.service",
    "nox-vm@old.service",
    "rhizome-lab.service",
  ]);
  assertEquals(await unitsOnScripts(`${dir}/missing`), []);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("vm: attached volumes are disks by their serial, outside the boot disks, and change the config hash", async () => {
  const g = {
    vcpus: 1,
    memoryMb: 512,
    disks: [{ path: "/var/lib/nox/volumes/a-root.raw", readonly: false }],
    nics: [],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd" as const,
    dataDir: "/var/lib/nox",
  };
  const sel = { ch: "v54.0", fw: DEFAULT_FW_TAG };
  const none = await buildPlan("a", g, "a-1", "x86_64", sel);
  const one = await buildPlan("a", g, "a-1", "x86_64", sel, [{
    name: "db",
    path: "/dev/ublkb1",
    serial: "nv-db",
  }]);
  assert(
    one.command.includes(
      "path=/dev/ublkb1,id=nv-db,image_type=raw,serial=nv-db",
    ),
  );
  assertEquals(one.disks.length, 1, "volumes aren't boot disks");
  assertEquals(one.launch.disks, ["/var/lib/nox/volumes/a-root.raw"]);
  assertEquals(one.volumes.length, 1);
  assert(none.hash !== one.hash);
});

Deno.test("host check: a VM part way through a migration isn't an orphan", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const n of ["arriving", "leaving", "stray"]) {
      await Deno.mkdir(`${dir}/${n}`);
    }
    await Deno.writeTextFile(`${dir}/arriving/.migrate-incoming`, "hv-1\n"); // migrateIncoming, until migrateFinish
    await Deno.mkdir(`${dir}/leaving/.migrate`); // migrateOut, while it sends
    const sup = {
      list: () => Promise.resolve(["arriving", "leaving", "stray"]),
    } as unknown as Parameters<typeof checkVms>[0];
    const { orphans } = await checkVms(sup, dir, []);
    assertEquals(orphans, [{ name: "stray", kind: "unit" }, {
      name: "stray",
      kind: "dir",
    }]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- migrateIn: the target's spec (nox-3) ----------------------------------

const MEDIA_NIC = {
  bridge: "rz-apps",
  mac: "02:31:03:a1:5c:17",
  ip: "10.250.0.11",
  prefix: 20,
  gateway: "10.250.0.1",
  mtu: 1420,
  isolated: true,
};
const mediaExport = (guestCaps: string[] = []) => ({
  spec: {
    worker: "metal-host-01",
    disks: [{
      path: "/mnt/data/nox/volumes/media-root.raw",
      serial: "media-0",
    }],
    nics: [MEDIA_NIC],
  },
  disks: [{
    path: "/mnt/data/nox/volumes/media-root.raw",
    sizeBytes: 1,
    allocatedBytes: 1,
  }],
  guestCaps,
});
const TARGET = {
  worker: "metal-host-00",
  dataDir: "/var/lib/nox",
  volDir: "/mnt/compute/nox/volumes",
};

Deno.test("incomingSpec: with no targetNics a VM keeps the source's NICs (an overlay move)", () => {
  const { spec, moves } = incomingSpec("media", mediaExport(), TARGET);
  assertEquals(spec.nics, [MEDIA_NIC]);
  assertEquals(spec.worker, "metal-host-00");
  assertEquals(spec.disks.map((d) => d.path), [
    "/mnt/compute/nox/volumes/media-root.raw",
  ]);
  assertEquals(moves, []);
});

Deno.test("incomingSpec: targetNics with another MAC is refused", () => {
  assertThrows(
    () =>
      incomingSpec("media", mediaExport(["setip"]), {
        ...TARGET,
        targetNics: [{ ...MEDIA_NIC, mac: "02:43:ce:11:3e:19" }],
      }),
    Error,
    "NIC 0's MAC would change (02:31:03:a1:5c:17 -> 02:43:ce:11:3e:19)",
  );
});

Deno.test("incomingSpec: targetNics with the same MAC and a new address moves it in the guest", () => {
  const lease = {
    bridge: "nat0",
    mac: MEDIA_NIC.mac,
    ip: "192.168.50.7",
    prefix: 24,
    gateway: "192.168.50.1",
  };
  const { spec, moves } = incomingSpec("media", mediaExport(["setip"]), {
    ...TARGET,
    targetNics: [lease],
  });
  assertEquals(spec.nics[0].bridge, "nat0");
  assertEquals(moves, [{
    old: "10.250.0.11",
    new: "192.168.50.7",
    prefix: 24,
    gateway: "192.168.50.1",
  }]);
  assertThrows(
    () =>
      incomingSpec("media", mediaExport(), { ...TARGET, targetNics: [lease] }),
    Error,
    "can't change it yet",
  );
});

Deno.test("migrate methods' arguments share no names with the global arguments (swamp fills one from the other)", () => {
  const globals = new Set(
    Object.keys(
      (ch.globalArguments as unknown as { shape: Record<string, unknown> })
        .shape,
    ),
  );
  // Passed explicitly by every workflow that calls the method.
  const allowed: Record<string, string[]> = { migrateIn: ["worker"] };
  const methods = ch.methods as unknown as Record<
    string,
    { arguments: { shape?: Record<string, unknown> } }
  >;
  const migrate = Object.keys(methods).filter((m) => m.startsWith("migrate"));
  assert(migrate.includes("migrateIn"));
  for (const m of migrate) {
    const shared = Object.keys(methods[m].arguments.shape ?? {}).filter((k) =>
      globals.has(k) && !(allowed[m] ?? []).includes(k)
    );
    assertEquals(
      shared,
      [],
      `${m} shares ${shared.join(", ")} with the global arguments`,
    );
  }
});

// ---- overlay bridges: rz-<id> and ov-<id>, setPrefix across them, setBridge

Deno.test("vm: overlay NICs on rz- and ov- bridges, hashed or not; other bridges aren't", () => {
  const nic = (
    bridge: string,
  ) => [{ bridge: "nox0", ip: "10.210.0.2" }, { bridge, ip: "10.250.0.5" }];
  assertEquals(rhizomeNic(nic("rz-apps")), {
    bridge: "rz-apps",
    wg: "rzw-apps",
    ip: "10.250.0.5",
  });
  assertEquals(rhizomeNic(nic("ov-apps")), {
    bridge: "ov-apps",
    wg: "ovw-apps",
    ip: "10.250.0.5",
  });
  assertEquals(rhizomeNic(nic("rz-x-0a1b2c3")), {
    bridge: "rz-x-0a1b2c3",
    wg: "rzw-x-0a1b2c3",
    ip: "10.250.0.5",
  });
  assertEquals(rhizomeNic(nic("ov-x-0a1b2c3")), {
    bridge: "ov-x-0a1b2c3",
    wg: "ovw-x-0a1b2c3",
    ip: "10.250.0.5",
  });
  for (
    const b of [
      "nox0",
      "rzw-apps",
      "ovw-apps",
      "ov-Apps",
      "ov-",
      "xx-apps",
      "ov-x-0A1b2c3",
      "ov-abcdefghijkl",
    ]
  ) {
    assertEquals(rhizomeNic(nic(b)), null, b);
  }
  assertEquals(
    rhizomeNic([{ bridge: "ov-apps", ip: null }]),
    null,
    "no address, no overlay NIC",
  );
  assertEquals(overlayId("ov-x-0a1b2c3"), "x-0a1b2c3");
  assertEquals(overlayId("nox0"), null);
  assert(sameBridge("rz-apps", "ov-apps"));
  assert(sameBridge("ov-x-0a1b2c3", "rz-x-0a1b2c3"));
  assert(sameBridge("nox0", "nox0"));
  assert(!sameBridge("rz-apps", "ov-lab"));
  assert(!sameBridge("rzw-apps", "ovw-apps"), "WireGuard links aren't bridges");
  assert(!sameBridge("rz-apps", "rzw-apps"));
});

Deno.test("vm: a moved NIC counts as running its config only when every tap is on the new bridge", () => {
  const base = {
    running: true,
    launchedBefore: "h1",
    hashBefore: "h1",
    masters: ["ov-apps", "ov-apps"],
    to: "ov-apps",
  };
  assert(bridgeCarries(base));
  assert(
    !bridgeCarries({ ...base, masters: ["ov-apps", "rz-apps"] }),
    "one tap still on the old bridge",
  );
  assert(
    !bridgeCarries({ ...base, masters: ["ov-apps", null] }),
    "a tap on no bridge",
  );
  assert(!bridgeCarries({ ...base, masters: [] }));
  assert(
    !bridgeCarries({ ...base, launchedBefore: "h0" }),
    "already waiting for a restart",
  );
  assert(!bridgeCarries({ ...base, launchedBefore: null }));
  assert(!bridgeCarries({ ...base, running: false }));
  assertEquals(
    linkMaster(
      "9: noxt1234abcd1: <BROADCAST,MULTICAST,UP> mtu 1420 qdisc fq master ov-apps state UP mode DEFAULT",
    ),
    "ov-apps",
  );
  assertEquals(
    linkMaster("9: noxt1234abcd1: <BROADCAST> mtu 1500 state DOWN"),
    null,
  );
});

const kvm = Deno.build.os === "linux" && await kvmPresent();

/**
 * A VM on this host, faked below the behavior: its files in a temp dataDir, a runner that answers
 * for links (`bridges`, and each tap's master in `taps`), and a supervisor whose VM runs or not.
 * The overlay NIC is the second, so tap names must follow the full NIC list.
 */
async function fakeVm(o: { running: boolean; overlay?: string }) {
  const dir = await Deno.makeTempDir({ prefix: "nox-vm-" });
  for (const f of ["root.raw", "fw", "ch"]) {
    await Deno.writeTextFile(`${dir}/${f}`, "");
  }
  const name = "web01";
  const bridges = new Set(["nox0", "rz-apps"]);
  // Links that aren't bridges (a WireGuard link): in /sys/class/net, without a bridge dir.
  const links = new Set<string>();
  const taps = new Map<string, string>();
  const calls: string[][] = [];
  // kvm_intel's nested parameter, as the host's KVM reports it.
  const kvmNested = { value: "N" };
  const runner: Runner = {
    run: (cmd, args) => {
      calls.push([cmd, ...args]);
      const ok = (stdout = "") =>
        Promise.resolve({ code: 0, stdout, stderr: "" });
      const no = () => Promise.resolve({ code: 1, stdout: "", stderr: "" });
      if (cmd === "cat" && args[0]?.startsWith("/sys/module/kvm_")) {
        return args[0] === "/sys/module/kvm_intel/parameters/nested"
          ? ok(kvmNested.value + "\n")
          : no();
      }
      if (cmd === "genisoimage") {
        return Deno.writeTextFile(args[args.indexOf("-output") + 1], "iso")
          .then(() => ok());
      }
      if (cmd === "test" && args[0] === "-d") {
        const b = /^\/sys\/class\/net\/([^/]+)\/bridge$/.exec(args[1]);
        if (b) return bridges.has(b[1]) ? ok() : no();
        const l = /^\/sys\/class\/net\/([^/]+)$/.exec(args[1]);
        return l && (bridges.has(l[1]) || links.has(l[1])) ? ok() : no();
      }
      if (cmd === "ip" && args[0] === "-o") {
        const tap = args[args.length - 1];
        const m = taps.get(tap);
        return m === undefined
          ? no()
          : ok(`9: ${tap}: <BROADCAST,UP> mtu 1420 master ${m} state UP`);
      }
      return ok();
    },
  };
  const state = { running: o.running };
  const handle = { kind: "systemd" as const, ref: `nox-vm@${name}` };
  const sup = {
    kind: "systemd",
    install: () => Promise.resolve(),
    prepare: () => Promise.resolve(handle),
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    status: () =>
      Promise.resolve({
        state: state.running ? "running" : "stopped",
        autostart: true,
      }),
    logs: () => Promise.resolve(""),
    setAutostart: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([name]),
  } as unknown as Supervisor;
  const globalArgs = {
    worker: "host-a",
    vcpus: 2,
    memoryMb: 1024,
    disks: [{ path: `${dir}/root.raw`, readonly: false }],
    nics: [
      {
        bridge: "nox0",
        mac: "02:aa:bb:cc:dd:01",
        ip: "10.210.0.2",
        prefix: 24,
        gateway: "10.210.0.1",
      },
      {
        bridge: o.overlay ?? "rz-apps",
        mac: "02:aa:bb:cc:dd:02",
        ip: "10.250.0.5",
        prefix: 16,
        gateway: "10.250.0.1",
        isolated: true,
        mtu: 1420,
      },
    ],
    cloudInit: { sshAuthorizedKeys: [], packages: [], runcmd: [] },
    autostart: true,
    nested: false,
    stopTimeoutSeconds: 60,
    supervisor: "systemd",
    firmware: `${dir}/fw`,
    chBinary: `${dir}/ch`,
    dataDir: dir,
  };
  const f = fakeCtx(name, globalArgs);
  f.store.set("vm", { spec: "vm", data: { supervisor: handle } });
  const ctx = {
    ...f.ctx,
    createFileWriter: () => ({
      writeText: () => Promise.resolve({ name: "f" }),
    }),
    _runner: runner,
    _supervisor: sup,
    _ch: { info: () => Promise.resolve({ state: "Running" }) },
  };
  const m = ch.methods as unknown as Record<
    string,
    { execute: (a: unknown, c: unknown) => Promise<unknown> }
  >;
  await m.update.execute({}, ctx);
  const vmDir = `${dir}/vms/${name}`;
  const read = async (f: string) =>
    (await Deno.readTextFile(`${vmDir}/${f}`)).trim();
  // The VM runs the config just applied, its overlay tap on the overlay bridge.
  await Deno.writeTextFile(
    `${vmDir}/launched.hash`,
    (await read("config.hash")) + "\n",
  );
  const overlayTap = await tapName(name, 1);
  taps.set(await tapName(name, 0), "nox0");
  taps.set(overlayTap, globalArgs.nics[1].bridge);
  const vm = () =>
    f.store.get("vm")!.data as {
      restartRequired: boolean;
      configHash: string;
      launchedConfigHash: string | null;
    };
  const spec = async () =>
    JSON.parse(await read("spec.json")) as {
      nics: { bridge: string; prefix?: number }[];
      nested?: boolean;
    };
  return {
    dir,
    kvmNested,
    vmDir,
    links,
    bridges,
    taps,
    calls,
    state,
    overlayTap,
    read,
    vm,
    spec,
    run: (method: string, args: unknown) => m[method].execute(args, ctx),
    /** Runs a method on another behavior (another VM name) on the same host and fakes. */
    runAs: (
      other: string,
      method: string,
      args: unknown,
      store = new Map(),
    ) => {
      const o = fakeCtx(other, globalArgs);
      for (const [k, v] of store) o.store.set(k, v);
      return m[method].execute(args, {
        ...ctx,
        ...o.ctx,
        globalArgs: ctx.globalArgs,
      }).then(() => o.store);
    },
    store: f.store,
    /** Runs a method with these definition arguments changed. */
    runWith: (method: string, g: Partial<typeof globalArgs>) =>
      m[method].execute({}, {
        ...ctx,
        globalArgs: { ...ctx.globalArgs, ...g },
      }),
    [Symbol.asyncDispose]: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test({
  name:
    "vm setBridge: the link renamed under a running VM, it moves with no restart required",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: true });
    const before = await v.read("config.hash");
    // The rename: rz-apps is ov-apps now, and the tap sits on it.
    v.bridges.delete("rz-apps");
    v.bridges.add("ov-apps");
    v.taps.set(v.overlayTap, "ov-apps");
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals((await v.spec()).nics.map((n) => n.bridge), [
      "nox0",
      "ov-apps",
    ]);
    const cfg = JSON.parse(await v.read("vm-config.json")) as {
      nics: { bridge: string }[];
    };
    assertEquals(cfg.nics.map((n) => n.bridge), ["nox0", "ov-apps"]);
    const after = await v.read("config.hash");
    assert(after !== before, "the bridge is in the config hash");
    assertEquals(await v.read("launched.hash"), after);
    assertEquals((await v.vm()).restartRequired, false);
  },
});

Deno.test({
  name:
    "vm setBridge: a tap still on the old bridge shows restart required, cleared by setBridge again once it's renamed",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: true });
    const launched = await v.read("launched.hash");
    v.bridges.add("ov-apps"); // both links exist: setBridge before the rename
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals((await v.spec()).nics[1].bridge, "ov-apps");
    assertEquals(await v.read("launched.hash"), launched);
    assertEquals((await v.vm()).restartRequired, true);
    // Nothing on rz-apps now, and the tap still isn't on ov-apps: still required.
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals((await v.vm()).restartRequired, true);
    // The rename happens; setBridge again (a no-op move) sees the tap on ov-apps.
    v.taps.set(v.overlayTap, "ov-apps");
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals((await v.vm()).restartRequired, false);
    assertEquals(await v.read("launched.hash"), await v.read("config.hash"));
  },
});

Deno.test({
  name: "vm setBridge: a VM already waiting for a restart keeps waiting",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: true });
    await Deno.writeTextFile(`${v.vmDir}/launched.hash`, "an-older-config\n");
    v.bridges.add("ov-apps");
    v.taps.set(v.overlayTap, "ov-apps");
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals(await v.read("launched.hash"), "an-older-config");
    assertEquals((await v.vm()).restartRequired, true);
  },
});

Deno.test({
  name:
    "vm setBridge: a stopped VM moves from its next start, its taps unasked",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const launched = await v.read("launched.hash");
    v.bridges.add("ov-apps");
    v.calls.length = 0;
    await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
    assertEquals((await v.spec()).nics[1].bridge, "ov-apps");
    assertEquals(await v.read("launched.hash"), launched);
    assertEquals(v.calls.filter((c) => c[0] === "ip").length, 0);
  },
});

Deno.test({
  name:
    "vm setBridge: refused when `to` isn't a bridge here; a no-op when no NIC names `from`",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: true });
    const hash = await v.read("config.hash");
    await assertRejects(
      () => v.run("setBridge", { from: "rz-apps", to: "ov-apps" }),
      Error,
      "ov-apps is not a bridge on this host",
    );
    v.links.add("ovw-apps"); // a link, but not a bridge
    await assertRejects(
      () => v.run("setBridge", { from: "rz-apps", to: "ovw-apps" }),
      Error,
      "ovw-apps is not a bridge on this host",
    );
    assertEquals((await v.spec()).nics[1].bridge, "rz-apps", "nothing written");
    assertEquals(await v.read("config.hash"), hash);
    await v.run("setBridge", { from: "rz-lab", to: "ov-lab" });
    assertEquals(await v.read("config.hash"), hash);
    assertEquals((await v.spec()).nics.map((n) => n.bridge), [
      "nox0",
      "rz-apps",
    ]);
    assertEquals((await v.vm()).restartRequired, false);
  },
});

Deno.test({
  name: "vm setPrefix: rz-<id> and ov-<id> name the same bridge",
  ignore: !kvm,
  fn: async () => {
    for (const [nic, arg] of [["rz-apps", "ov-apps"], ["ov-apps", "rz-apps"]]) {
      await using v = await fakeVm({ running: false, overlay: nic });
      await v.run("setPrefix", { bridge: arg, prefix: 20 });
      const nics = (await v.spec()).nics;
      assertEquals(
        nics[1],
        { ...nics[1], bridge: nic, prefix: 20 },
        `${arg} finds the NIC on ${nic}`,
      );
      assertEquals(nics[0].prefix, 24, "the other NIC keeps its prefix");
      await assertRejects(
        () => v.run("setPrefix", { bridge: "ov-lab", prefix: 20 }),
        Error,
        "has no NIC on ov-lab",
      );
    }
  },
});

Deno.test({
  name:
    "vm setBridge: a new VMM or firmware not yet reapplied keeps restart required, after the move and its clearing run",
  ignore: !kvm,
  fn: async () => {
    // As after host.upgrade: what the VM would be applied with now differs from what it runs,
    // though config.hash on disk (written before) still matches launched.hash. A firmware path
    // in the saved spec stands in for the host's new selection.
    const upgrade = async (v: Awaited<ReturnType<typeof fakeVm>>) => {
      await Deno.writeTextFile(`${v.dir}/fw2`, "");
      const spec = JSON.parse(await v.read("spec.json"));
      await Deno.writeTextFile(
        `${v.vmDir}/spec.json`,
        JSON.stringify({ ...spec, firmware: `${v.dir}/fw2` }),
      );
    };
    {
      await using v = await fakeVm({ running: true });
      const launched = await v.read("launched.hash");
      await upgrade(v);
      v.bridges.add("ov-apps");
      v.taps.set(v.overlayTap, "ov-apps");
      await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
      assertEquals((await v.spec()).nics[1].bridge, "ov-apps");
      assertEquals(await v.read("launched.hash"), launched);
      assertEquals((await v.vm()).restartRequired, true);
    }
    {
      // Moved before the rename (pending), then the host upgraded: the clearing run leaves it.
      await using v = await fakeVm({ running: true });
      v.bridges.add("ov-apps");
      await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
      assertEquals((await v.vm()).restartRequired, true);
      await upgrade(v);
      v.taps.set(v.overlayTap, "ov-apps");
      await v.run("setBridge", { from: "rz-apps", to: "ov-apps" });
      assertEquals((await v.vm()).restartRequired, true);
    }
  },
});

// nestedRefusal answers for x86_64 hosts; the methods use the host's own arch.
const x86Kvm = kvm && Deno.build.arch === "x86_64";

Deno.test({
  name:
    "vm resize: nested on is refused on a host whose KVM has nested off, and nothing changes",
  ignore: !x86Kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const hash = await v.read("config.hash");
    await assertRejects(
      () => v.run("resize", { nested: "on" }),
      Error,
      "nested=N",
    );
    assertEquals((await v.spec()).nested, false);
    assertEquals(await v.read("config.hash"), hash);
  },
});

Deno.test({
  name:
    "vm resize: nested on, on a host with nested KVM, is in the VM's config and spec.json (buildPlan turns it into --cpus nested=on)",
  ignore: !x86Kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    v.kvmNested.value = "Y";
    await v.run("resize", { nested: "on" });
    assertEquals((await v.spec()).nested, true);
    assertEquals(JSON.parse(await v.read("vm-config.json")).nested, true);
    // A later resize of something else keeps it.
    await v.run("resize", { vcpus: 4 });
    assertEquals((await v.spec()).nested, true);
  },
});

Deno.test({
  name:
    "vm reapply: a VM already nested here only warns when the host's KVM turns nested off",
  ignore: !x86Kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    v.kvmNested.value = "Y";
    await v.run("resize", { nested: "on" });
    v.kvmNested.value = "N";
    await v.run("reapply", {});
    assertEquals((await v.spec()).nested, true);
  },
});

Deno.test({
  name:
    "vm create: nested on a host whose KVM has nested off is refused before the VM's directory is made",
  ignore: !x86Kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    // A second VM on the same host, defined with nested on.
    await Deno.remove(v.vmDir, { recursive: true });
    await assertRejects(
      () => v.runWith("create", { nested: true }),
      Error,
      "nested=N",
    );
    await assertRejects(() => Deno.stat(v.vmDir), Deno.errors.NotFound);
  },
});

// ---- the VM's immutable ID (nox-76) -----------------------------------------

const isUuidV4 = (s: unknown) => typeof s === "string" && VM_ID_RE.test(s);
const ID_A = "6f1c1a52-3a5e-4c39-9d1e-0a6f7e2b9c11";
const ID_B = "0b7e8f40-91d2-4e6a-a3c4-5d2e1f0a9b88";

/** Every file under `dir` and its content: to show a refused method changed nothing. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const e of Deno.readDir(dir)) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) {
      for (const [k, v] of Object.entries(await snapshot(p))) {
        out[`${e.name}/${k}`] = v;
      }
    } else out[e.name] = await Deno.readTextFile(p).catch(() => "?");
  }
  return out;
}

Deno.test("vm id: made once, kept, refused when another is asked for, one under concurrent first writes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vm-id-" });
  try {
    const id = await ensureVmId(dir, "web01");
    assert(isUuidV4(id), id);
    assertEquals(await Deno.readTextFile(`${dir}/${VM_ID_FILE}`), id + "\n");
    assertEquals(await ensureVmId(dir, "web01"), id);
    assertEquals(await ensureVmId(dir, "web01", id), id);
    const err = await assertRejects(
      () => ensureVmId(dir, "web01", ID_B),
      Error,
    );
    assert(err.message.includes(id) && err.message.includes(ID_B), err.message);
    assertEquals(await readVmId(dir), id);

    // A dir with no ID: many first writes at once agree on one, and no temp file stays.
    await Deno.remove(`${dir}/${VM_ID_FILE}`);
    const ids = await Promise.all(
      Array.from({ length: 16 }, () => ensureVmId(dir, "web01")),
    );
    assertEquals(new Set(ids).size, 1);
    assertEquals(await readVmId(dir), ids[0]);
    assertEquals(
      (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name),
      [VM_ID_FILE],
    );

    // An empty file holds no ID: it's replaced.
    await Deno.writeTextFile(`${dir}/${VM_ID_FILE}`, "");
    assertEquals(await ensureVmId(dir, "web01", ID_A), ID_A);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vm id: the record's id is optional for older records; an export from before IDs has none", () => {
  const rec = {
    name: "web01",
    host: "hv1",
    worker: "hv1",
    state: "stopped",
    vmmState: null,
    pid: null,
    supervisor: { kind: "systemd", ref: "nox-vm@web01" },
    autostart: true,
    vcpus: 2,
    memoryMb: 1024,
    vmDir: "/x",
    apiSocket: "/x/api.sock",
    vsockSocket: null,
    consoleLog: "/x/console.log",
    disks: [],
    nics: [],
    ip: null,
    configHash: "",
    launchedConfigHash: null,
    restartRequired: false,
    chVersion: null,
    firmwareTag: null,
    consoleKey: null,
    lastError: null,
    syncedAt: "2026-01-01T00:00:00Z",
  };
  assert(VmSchema.safeParse(rec).success);
  assertEquals(VmSchema.parse({ ...rec, id: ID_A }).id, ID_A);
  const exp = ExportSchema.parse({
    source: "hv1",
    spec: {},
    instanceId: "web01-abcd1234",
    consolePub: null,
    knownHosts: null,
    chVersion: "v1",
    firmwareTag: "f1",
    disks: [],
  });
  assertEquals(exp.vmId, null);
});

Deno.test({
  name:
    "vm create: with id the dir and record carry it, the same id again converges, another is refused with nothing changed",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    await Deno.remove(v.vmDir, { recursive: true });
    v.store.delete("vm");
    await v.run("create", { id: ID_A });
    assertEquals(await v.read(VM_ID_FILE), ID_A);
    assertEquals((await v.vm() as { id?: string }).id, ID_A);
    await v.run("create", { id: ID_A });
    await v.run("create", {});
    assertEquals((await v.vm() as { id?: string }).id, ID_A);

    const before = await snapshot(v.dir);
    const rec = structuredClone(v.store.get("vm"));
    await assertRejects(
      () => v.run("create", { id: ID_B }),
      Error,
      `VM web01 already exists with id ${ID_A}; this create asked for id ${ID_B}. Nothing was changed`,
    );
    assertEquals(await snapshot(v.dir), before);
    assertEquals(v.store.get("vm"), rec);
  },
});

Deno.test({
  name:
    "vm create: without id one is made; delete then create of the same name gets another",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    await Deno.remove(v.vmDir, { recursive: true });
    v.store.delete("vm");
    await v.run("create", {});
    const first = (await v.vm() as { id?: string }).id;
    assert(isUuidV4(first), String(first));
    assertEquals(await v.read(VM_ID_FILE), first);
    await v.run("delete", { force: false });
    assertEquals(v.store.get("vm"), undefined);
    await v.run("create", {});
    const second = (await v.vm() as { id?: string }).id;
    assert(isUuidV4(second) && second !== first, `${first} then ${second}`);
    // A recreate may also take the caller's ID: the old one is gone with its dir.
    await v.run("delete", { force: false });
    await v.run("create", { id: ID_B });
    assertEquals((await v.vm() as { id?: string }).id, ID_B);
  },
});

Deno.test({
  name:
    "vm id: kept by update, resize, reapply, start, stop and sync; a VM from before IDs gets one at its first sync, the same after",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const id = await v.read(VM_ID_FILE);
    assert(isUuidV4(id), id);
    const recId = async () => (await v.vm() as { id?: string }).id;
    for (
      const [method, args] of [
        ["update", {}],
        ["resize", { vcpus: 4 }],
        ["reapply", {}],
        ["start", { waitSeconds: 0 }],
        ["stop", {}],
        ["sync", {}],
      ] as const
    ) {
      v.state.running = method === "start"; // the fake supervisor's start doesn't start it
      await v.run(method, args);
      assertEquals(await recId(), id, `after ${method}`);
      assertEquals(await v.read(VM_ID_FILE), id, `after ${method}`);
    }

    // As before IDs: no file, and a record without one.
    await Deno.remove(`${v.vmDir}/${VM_ID_FILE}`);
    const { id: _, ...old } = v.store.get("vm")!.data;
    v.store.set("vm", { spec: "vm", data: old });
    await v.run("sync", {});
    const minted = await recId();
    assert(isUuidV4(minted) && minted !== id, String(minted));
    assertEquals(await v.read(VM_ID_FILE), minted);
    await v.run("sync", {});
    await v.run("sync", {});
    assertEquals(await recId(), minted);
  },
});

Deno.test({
  name:
    "vm renameFrom: the record under the new name carries the VM's id; renameCleanup on the old name leaves it",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const id = await v.read(VM_ID_FILE);
    const store = await v.runAs("web02", "renameFrom", {
      from: "web01",
      disks: [],
    });
    const rec = store.get("vm")!.data as { id?: string; name: string };
    assertEquals(rec.name, "web02");
    assertEquals(rec.id, id);
    assertEquals(
      (await Deno.readTextFile(`${v.dir}/vms/web02/${VM_ID_FILE}`)).trim(),
      id,
    );
    // Again (a re-run after a failure part way): the same.
    const again = await v.runAs("web02", "renameFrom", {
      from: "web01",
      disks: [],
    }, store);
    assertEquals((again.get("vm")!.data as { id?: string }).id, id);
    await v.run("renameCleanup", {});
    assertEquals(
      (await Deno.readTextFile(`${v.dir}/vms/web02/${VM_ID_FILE}`)).trim(),
      id,
    );
  },
});

Deno.test({
  name:
    "vm migration: the export carries the id; on the target, an arriving VM isn't given one of its own",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const id = await v.read(VM_ID_FILE);
    // As with the host's selected builds (the fake's are overrides, which can't move).
    const cfg = JSON.parse(await v.read("vm-config.json"));
    await Deno.writeTextFile(
      `${v.vmDir}/vm-config.json`,
      JSON.stringify({ ...cfg, chVersion: "v1", firmwareTag: "f1" }),
    );
    await v.run("migrateExport", { offline: true });
    const exp = ExportSchema.parse(
      (v.store.get("migration")!.data as { export: unknown }).export,
    );
    assertEquals(exp.vmId, id);

    // The target's dir part way through migrateIn: the marker is there before the source's ID.
    const target = await Deno.makeTempDir({ prefix: "vm-id-in-" });
    try {
      await Deno.writeTextFile(`${target}/${INCOMING_MARKER}`, "hv1\n");
      const observe = (prev: VmData | null) =>
        observeVm({
          name: "web01",
          dir: target,
          vcpus: 2,
          memoryMb: 1024,
          prev,
          h: { kind: "systemd", ref: "nox-vm@web01" },
          sup: {
            status: () =>
              Promise.resolve({ state: "stopped", autostart: true }),
            logs: () => Promise.resolve(""),
          } as unknown as Supervisor,
        });
      assertEquals((await observe(null)).id, null);
      assertEquals(
        await Array.fromAsync(Deno.readDir(target)).then((es) =>
          es.map((e) => e.name)
        ),
        [INCOMING_MARKER],
      );
      // migrateIn writes the source's; migrateFinish removes the marker; the record has the source's.
      await Deno.writeTextFile(`${target}/${VM_ID_FILE}`, exp.vmId + "\n");
      assertEquals((await observe(null)).id, id);
      await Deno.remove(`${target}/${INCOMING_MARKER}`);
      assertEquals((await observe(null)).id, id);
      // A dir that's gone keeps the last record's.
      await Deno.remove(target, { recursive: true });
      assertEquals(
        (await observe({ id } as VmData)).id,
        id,
      );
    } finally {
      await Deno.remove(target, { recursive: true }).catch(() => {});
    }
  },
});

// ---- requireNew: a create that refuses what exists --------------------------

/** The host of {@link fakeVm} without its VM: no directory, no record. */
async function emptyHost() {
  const v = await fakeVm({ running: false });
  await Deno.remove(v.vmDir, { recursive: true });
  v.store.clear();
  await Deno.mkdir(`${v.dir}/volumes`, { recursive: true });
  return v;
}

/** A method refuses, names `what`, and leaves every file and record as it was. */
async function refuses(
  v: Awaited<ReturnType<typeof fakeVm>>,
  method: string,
  args: unknown,
  what: string,
) {
  const files = await snapshot(v.dir);
  const recs = structuredClone([...v.store]);
  const err = await assertRejects(() => v.run(method, args), Error, what);
  assert(err.message.startsWith("VM web01 already exists: "), err.message);
  assert(err.message.includes("asked for a new one"), err.message);
  assert(err.message.includes("Nothing that exists was changed"), err.message);
  assertEquals(await snapshot(v.dir), files);
  assertEquals([...v.store], recs);
}

Deno.test({
  name:
    "vm requireNew: a leftover VM directory is refused, with and without vm-id, volumes.json or the same id; without the flag it is adopted",
  ignore: !kvm,
  fn: async () => {
    const volumes = JSON.stringify([
      { name: "data", path: "/dev/mapper/nox-data", serial: "data" },
    ]);
    for (
      const files of [
        {},
        { [VM_ID_FILE]: `${ID_A}\n` },
        { "volumes.json": volumes },
        { [VM_ID_FILE]: `${ID_A}\n`, "volumes.json": volumes },
      ] as Record<string, string>[]
    ) {
      await using v = await emptyHost();
      await Deno.mkdir(v.vmDir, { recursive: true });
      for (const [f, text] of Object.entries(files)) {
        await Deno.writeTextFile(`${v.vmDir}/${f}`, text);
      }
      const what = `its directory ${v.vmDir}`;
      await refuses(v, "checkNew", {}, what);
      await refuses(v, "create", { requireNew: true }, what);
      await refuses(v, "create", { requireNew: true, id: ID_A }, what);
      await v.run("create", { requireNew: false, id: ID_A });
      const rec = v.vm() as unknown as {
        id: string;
        volumes: { name: string }[];
      };
      assertEquals(rec.id, ID_A);
      assertEquals(
        (rec.volumes ?? []).map((x) => x.name),
        "volumes.json" in files ? ["data"] : [],
        "as before: its volumes come with it",
      );
    }
  },
});

Deno.test({
  name:
    "vm requireNew: a VM's record alone is refused; one with a record and a directory names both; without the flag create converges",
  ignore: !kvm,
  fn: async () => {
    await using v = await emptyHost();
    await v.run("create", { id: ID_A });
    await refuses(v, "create", { requireNew: true, id: ID_A }, "its record, ");
    await refuses(v, "checkNew", {}, `its directory ${v.vmDir}`);
    await v.run("create", { id: ID_A });
    await Deno.remove(v.vmDir, { recursive: true });
    await refuses(v, "checkNew", {}, "its record.");
    await refuses(v, "create", { requireNew: true }, "its record.");
  },
});

Deno.test({
  name:
    "vm checkNew: finds a leftover root disk under the host's storage path, or the default on a host with none set; create leaves the disk to its caller",
  ignore: !kvm,
  fn: async () => {
    await using v = await emptyHost();
    const old = `${v.dir}/volumes/web01-root.raw`;
    await Deno.writeTextFile(old, "someone's data");
    await refuses(v, "checkNew", {}, `its root disk ${old}`);
    await v.run("create", { requireNew: true });
    await v.run("delete", { force: false });
    await Deno.remove(old);

    const storage = `${v.dir}/storage`;
    await Deno.mkdir(`${storage}/volumes`, { recursive: true });
    await writeHostConfig(v.dir, {
      ...await readHostConfig(v.dir),
      storageDir: storage,
    });
    await v.run("checkNew", {});
    // A dangling symlink is something there too.
    await Deno.symlink("/nonexistent", `${storage}/volumes/web01-root.raw`);
    await refuses(v, "checkNew", {}, `${storage}/volumes/web01-root.raw`);
  },
});

Deno.test({
  name:
    "vm requireNew: a new VM is made, records nothing in the check, takes no keys left under its name, and is made again right after its delete",
  ignore: !kvm,
  fn: async () => {
    await using v = await emptyHost();
    const files = await snapshot(v.dir);
    await v.run("checkNew", {});
    assertEquals(await snapshot(v.dir), files);
    assertEquals(v.store.size, 0);
    v.store.set("keys", {
      spec: "keys",
      data: {
        keys: [{
          label: "old",
          publicKey: "ssh-ed25519 AAAA old",
          fingerprint: "SHA256:old",
          addedAt: "2026-01-01T00:00:00Z",
          addedBy: null,
        }],
        loginUser: null,
        status: "synced",
        desiredHash: "",
        appliedHash: null,
        appliedAt: null,
        checkedAt: null,
        driftFixedAt: null,
        unmanagedKeys: 0,
        lastError: null,
      },
    });
    const keys = () =>
      (v.store.get("keys")!.data as { keys: { label: string }[] }).keys;
    await v.run("create", { requireNew: true, id: ID_A });
    assertEquals(keys(), []);
    assertEquals((v.vm() as unknown as { id: string }).id, ID_A);
    await v.run("delete", { force: false });
    await v.run("checkNew", {});
    await v.run("create", { requireNew: true, id: ID_B });
    assertEquals((v.vm() as unknown as { id: string }).id, ID_B);
  },
});

Deno.test({
  name:
    "vm renameFrom: refuses a new name whose directory or root disk is already there, with nothing changed",
  ignore: !kvm,
  fn: async () => {
    await using v = await fakeVm({ running: false });
    const disks = [{ from: `${v.dir}/root.raw`, to: `${v.dir}/new.raw` }];
    const run = () => v.runAs("web02", "renameFrom", { from: "web01", disks });
    await Deno.writeTextFile(`${v.dir}/new.raw`, "someone's data");
    let files = await snapshot(v.dir);
    await assertRejects(run, Error, "already exists on this host");
    assertEquals(await snapshot(v.dir), files);
    await Deno.remove(`${v.dir}/new.raw`);
    await Deno.mkdir(`${v.dir}/vms/web02`);
    files = await snapshot(v.dir);
    await assertRejects(run, Error, "already exists on this host");
    assertEquals(await snapshot(v.dir), files);
  },
});
