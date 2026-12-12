import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { FakeHost } from "./movehost_testing.ts";
import {
  bridgeFor,
  moveNetwork,
  pendingNetMove,
  specFromDisk,
} from "./netmove.ts";
import { renderNetDropIn } from "./netunit.ts";

const BIN = "/opt/vm/nox-host/nox-host";

/** A host with network `lan` on the old names: nox0 up with a VM's tap on it, nox_lan, nox-net@lan running. */
async function oldHost(o: { bridge?: string; up?: boolean } = {}) {
  const root = await Deno.makeTempDir();
  const unitDir = `${root}/units`, dir = `${root}/networks/lan`;
  await Deno.mkdir(unitDir, { recursive: true });
  await Deno.mkdir(dir, { recursive: true });
  const bridge = o.bridge ?? "nox0", up = o.up ?? true;
  const natJson = JSON.stringify(
    {
      version: 1,
      name: "lan",
      bridge,
      mac: "02:00:00:00:00:01",
      address: "10.210.0.1/24",
      nat: true,
      nftFile: `${dir}/nat.nft`,
      nftTable: "nox_lan",
    },
    null,
    2,
  ) + "\n";
  const nft = `# Managed by @ehazlett/nox — do not edit.
table ip nox_lan {}
delete table ip nox_lan
table ip nox_lan {
  chain forward {
    iifname "${bridge}" accept
  }
}
`;
  await Deno.writeTextFile(`${dir}/nat.json`, natJson);
  await Deno.writeTextFile(`${dir}/nat.nft`, nft);
  await Deno.writeTextFile(`${unitDir}/nox-net@.service`, "[Unit]\n");
  await Deno.mkdir(`${unitDir}/nox-net@lan.service.d`);
  const oldDropIn = renderNetDropIn(dir, BIN);
  await Deno.writeTextFile(
    `${unitDir}/nox-net@lan.service.d/10-nox-host.conf`,
    oldDropIn,
  );
  const h = new FakeHost(unitDir, BIN);
  if (up) {
    h.links.set(bridge, { up: true, altnames: [] });
    h.links.set("tap0", { up: true, altnames: [], master: bridge });
    h.tables.add("nox_lan");
    h.routes.set(bridge, [{ dst: "10.99.0.0/24", protocol: "static" }]);
  }
  h.unit("nox-net@lan.service").active = up;
  h.unit("nox-net@lan.service").enabled = true;
  const spec = (await specFromDisk("lan", dir, BIN, {
    from: "nox-net@lan.service",
    to: "vm-net@lan.service",
  }))!;
  return { root, unitDir, dir, h, spec, natJson, nft, oldDropIn };
}

const exists = async (p: string) => {
  try {
    await Deno.lstat(p);
    return true;
  } catch {
    return false;
  }
};

Deno.test("netmove: the old default bridge means the new one; others keep their name", () => {
  assertEquals(bridgeFor("nox0"), "vm0");
  assertEquals(bridgeFor("vm0"), "vm0");
  assertEquals(bridgeFor("br-lab"), "br-lab");
});

Deno.test("netmove: a running network moves in place, its VM's tap staying on the bridge", async () => {
  const t = await oldHost();
  assertEquals(t.spec.to, {
    bridge: "vm0",
    table: "vm_lan",
    unit: "vm-net@lan.service",
  });
  const r = await moveNetwork(t.h, t.spec, t.unitDir);
  assertEquals(r.moved, [
    "bridge nox0 → vm0",
    "nft table nox_lan → vm_lan",
    "unit nox-net@lan.service → vm-net@lan.service",
  ]);
  // Renamed, not recreated: the tap is on it, the old name finds it, its routes are back.
  assertEquals(t.h.links.get("vm0"), { up: true, altnames: ["nox0"] });
  assertEquals(t.h.links.get("tap0")?.master, "vm0");
  assertEquals(t.h.find("nox0"), "vm0");
  assertEquals(t.h.routes.get("vm0")?.length, 2);
  assertEquals([...t.h.tables], ["vm_lan"]);
  // The old unit retired without its stop (nat down would have deleted the bridge).
  assert(!t.h.nat.some((n) => n.startsWith("down")), t.h.nat.join("; "));
  assertEquals(t.h.units.get("vm-net@lan.service"), {
    active: true,
    enabled: true,
  });
  assertEquals(t.h.units.get("nox-net@lan.service"), {
    active: false,
    enabled: false,
  });
  assert(!(await exists(`${t.unitDir}/nox-net@lan.service.d`)));
  assert(
    !(await exists(`${t.unitDir}/nox-net@.service`)),
    "old template goes with its last unit",
  );
  assert(await exists(`${t.unitDir}/vm-net@.service`));
  const j = JSON.parse(await Deno.readTextFile(`${t.dir}/nat.json`));
  assertEquals([j.bridge, j.nftTable, j.mac], [
    "vm0",
    "vm_lan",
    "02:00:00:00:00:01",
  ]);
  const nft = await Deno.readTextFile(`${t.dir}/nat.nft`);
  assert(nft.includes(`iifname "vm0"`) && nft.includes("table ip vm_lan {"));
  // The table swap was one transaction.
  const swap = t.h.calls.find((c) => c.startsWith("nft -f - <<"))!;
  assert(
    swap.includes("table ip vm_lan {") &&
      swap.includes("delete table ip nox_lan"),
  );
  // Done: nothing more to move.
  assertEquals((await moveNetwork(t.h, t.spec, t.unitDir)).moved, []);
  await Deno.remove(t.root, { recursive: true });
});

for (
  const [step, fail] of [
    ["the new unit's start", "systemctl start vm-net@lan.service"],
    ["the table swap", "nft -f -"],
    ["the altname", "altname nox0"],
    ["retiring the old unit", "systemctl disable --quiet nox-net@lan.service"],
  ]
) {
  Deno.test(`netmove: a failure at ${step} is undone`, async () => {
    const t = await oldHost();
    t.h.failOn = [fail];
    await assertRejects(
      () => moveNetwork(t.h, t.spec, t.unitDir),
      Error,
      "undone",
    );
    t.h.failOn = [];
    assertEquals(t.h.links.get("nox0"), { up: true, altnames: [] });
    assert(!t.h.links.has("vm0"));
    assertEquals(t.h.links.get("tap0")?.master, "nox0");
    assertEquals([...t.h.tables], ["nox_lan"]);
    assert(!t.h.nat.some((n) => n.startsWith("down")), t.h.nat.join("; "));
    assertEquals(t.h.units.get("nox-net@lan.service"), {
      active: true,
      enabled: true,
    });
    assert(!t.h.units.get("vm-net@lan.service")?.active);
    assert(!t.h.units.get("vm-net@lan.service")?.enabled);
    assertEquals(
      await Deno.readTextFile(
        `${t.unitDir}/nox-net@lan.service.d/10-nox-host.conf`,
      ),
      t.oldDropIn,
    );
    assert(!(await exists(`${t.unitDir}/vm-net@lan.service.d`)));
    assertEquals(await Deno.readTextFile(`${t.dir}/nat.json`), t.natJson);
    assertEquals(await Deno.readTextFile(`${t.dir}/nat.nft`), t.nft);
    // And it moves on the next try.
    assertEquals((await moveNetwork(t.h, t.spec, t.unitDir)).moved.length, 3);
    await Deno.remove(t.root, { recursive: true });
  });
}

Deno.test("netmove: a host that refuses altnames stays on the old names, unchanged", async () => {
  const t = await oldHost();
  t.h.noAltnames = true;
  const r = await moveNetwork(t.h, t.spec, t.unitDir);
  assertEquals(r.moved, []);
  assert(r.stayed?.includes("refuses altnames"));
  assert(t.h.links.has("nox0") && !t.h.links.has("vm0"));
  assertEquals([...t.h.tables], ["nox_lan"]);
  assertEquals(await Deno.readTextFile(`${t.dir}/nat.json`), t.natJson);
  assertEquals(t.h.units.get("nox-net@lan.service")?.active, true);
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("netmove: a network that isn't up moves its unit only, and loads no table", async () => {
  const t = await oldHost({ up: false });
  const r = await moveNetwork(t.h, t.spec, t.unitDir);
  assertEquals(r.moved, ["unit nox-net@lan.service → vm-net@lan.service"]);
  assertEquals(t.h.tables.size, 0);
  assertEquals(t.h.links.size, 0);
  assertEquals(t.h.units.get("vm-net@lan.service"), {
    active: false,
    enabled: true,
  });
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("netmove: a bridge with its own name keeps it; the table and unit move", async () => {
  const t = await oldHost({ bridge: "br-lab" });
  const r = await moveNetwork(t.h, t.spec, t.unitDir);
  assertEquals(r.moved, [
    "nft table nox_lan → vm_lan",
    "unit nox-net@lan.service → vm-net@lan.service",
  ]);
  assertEquals(t.h.links.get("br-lab"), { up: true, altnames: [] });
  assertEquals([...t.h.tables], ["vm_lan"]);
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("netmove: with both bridges there, the old one is left and reported", async () => {
  const t = await oldHost();
  t.h.links.set("vm0", { up: true, altnames: [] });
  const p = await pendingNetMove(t.h, t.spec, t.unitDir);
  assertEquals(p.bridge, undefined);
  assert(p.conflict?.includes("both nox0 and vm0"));
  await Deno.remove(t.root, { recursive: true });
});
