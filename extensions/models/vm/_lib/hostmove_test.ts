import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { FakeHost } from "./movehost_testing.ts";
import {
  dirMoves,
  type HostMoveEnv,
  hostMovePlan,
  moveDir,
  movedPath,
  moveHostDirs,
  moveHostRest,
  planHostMove,
} from "./hostmove.ts";
import { renderNetDropIn } from "./netunit.ts";
import { SystemdSupervisor } from "./supervisor/systemd.ts";

/**
 * A host on the old names in a temp root: <root>/var/lib/nox with network
 * `lan` (nox0 up, a tap on it, nox_lan, nox-net@lan running) and VMs `up`
 * (running) and `down` (stopped) on nox-vm@ units; <root>/opt/nox; the old
 * sysctl file.
 */
async function oldHost() {
  const root = await Deno.makeTempDir();
  const data = { from: `${root}/var/lib/nox`, to: `${root}/var/lib/vm` };
  const opt = { from: `${root}/opt/nox`, to: `${root}/opt/vm` };
  const sysctl = { from: `${root}/90-nox.conf`, to: `${root}/90-vm.conf` };
  const unitDir = `${root}/units`;
  const hostBin = `${opt.to}/nox-host/nox-host`;
  const net = `${data.from}/networks/lan`;
  await Deno.mkdir(net, { recursive: true });
  await Deno.mkdir(`${opt.from}/nox-host`, { recursive: true });
  await Deno.writeTextFile(`${opt.from}/nox-host/nox-host`, "");
  await Deno.mkdir(`${data.from}/vms/up`, { recursive: true });
  await Deno.writeTextFile(`${data.from}/vms/up/disk.raw`, "disk");
  await Deno.writeTextFile(sysctl.from, "net.ipv4.ip_forward = 1\n");
  await Deno.writeTextFile(
    `${net}/nat.json`,
    JSON.stringify({
      version: 1,
      name: "lan",
      bridge: "nox0",
      address: "10.210.0.1/24",
      nat: true,
      nftFile: `${net}/nat.nft`,
      nftTable: "nox_lan",
    }),
  );
  await Deno.writeTextFile(
    `${net}/nat.nft`,
    "table ip nox_lan {}\ndelete table ip nox_lan\ntable ip nox_lan {\n}\n",
  );
  await Deno.mkdir(`${unitDir}/nox-net@lan.service.d`, { recursive: true });
  await Deno.writeTextFile(`${unitDir}/nox-net@.service`, "[Unit]\n");
  await Deno.writeTextFile(
    `${unitDir}/nox-net@lan.service.d/10-nox-host.conf`,
    renderNetDropIn(net, hostBin),
  );
  await Deno.writeTextFile(`${unitDir}/nox-vm@.service`, "[Unit]\n");
  for (const vm of ["up", "down"]) {
    await Deno.mkdir(`${unitDir}/nox-vm@${vm}.service.d`);
    await Deno.writeTextFile(
      `${unitDir}/nox-vm@${vm}.service.d/10-launch.conf`,
      `[Service]\nExecStart=/opt/nox/nox-host/nox-host vm run /var/lib/nox/vms/${vm}/launch.json\n`,
    );
  }
  const h = new FakeHost(unitDir, hostBin);
  h.links.set("nox0", { up: true, altnames: [] });
  h.links.set("tap-up", { up: true, altnames: [], master: "nox0" });
  h.tables.add("nox_lan");
  for (
    const [u, active] of [["nox-net@lan.service", true], [
      "nox-vm@up.service",
      true,
    ], ["nox-vm@down.service", false]] as const
  ) {
    h.unit(u).active = active;
    h.unit(u).enabled = true;
  }
  let canNat = true;
  const env: HostMoveEnv = {
    runner: h,
    dataDir: "/var/lib/vm",
    networksDir: () => `${data.to}/networks`,
    hostBin,
    hostCanNat: () => Promise.resolve(canNat),
    supervisor: new SystemdSupervisor(h, unitDir, hostBin, () => true),
    unitDir,
    dirs: [data, opt],
    sysctl,
  };
  return {
    root,
    data,
    opt,
    sysctl,
    unitDir,
    h,
    env,
    setCanNat: (v: boolean) => canNat = v,
  };
}

const isLink = async (p: string) => (await Deno.lstat(p)).isSymlink;

Deno.test("hostmove: the data dir moves only when it is the default (or the old default)", () => {
  assertEquals(dirMoves("/var/lib/vm").map((m) => m.from), [
    "/var/lib/nox",
    "/opt/nox",
  ]);
  assertEquals(dirMoves("/var/lib/nox/").map((m) => m.from), [
    "/var/lib/nox",
    "/opt/nox",
  ]);
  assertEquals(dirMoves("/data/vms").map((m) => m.from), ["/opt/nox"]);
});

Deno.test("hostmove: a whole host moves in place; old paths stay as symlinks; nothing left to do", async () => {
  const t = await oldHost();
  const plan = await planHostMove(t.env);
  assertEquals(plan.length, 6, plan.join("\n"));
  assert(plan[0].startsWith(`${t.data.from} → ${t.data.to}`));
  assert(
    plan.some((l) =>
      l.startsWith(
        "network lan: bridge nox0 → vm0, nft table nox_lan → vm_lan, unit",
      )
    ),
  );
  assert(plan.some((l) => l.startsWith("VM up: unit nox-vm@up → vm@up")));

  const dirs = await moveHostDirs(t.env);
  assertEquals(dirs.moved, [
    `${t.data.from} → ${t.data.to}`,
    `${t.opt.from} → ${t.opt.to}`,
  ]);
  assert(await isLink(t.data.from) && await isLink(t.opt.from));
  assertEquals(
    await Deno.readTextFile(`${t.data.from}/vms/up/disk.raw`),
    "disk",
  );
  assertEquals(await Deno.readTextFile(`${t.data.to}/vms/up/disk.raw`), "disk");
  // install writes the new sysctl file between the two halves.
  await Deno.writeTextFile(t.sysctl.to, "net.ipv4.ip_forward = 1\n");

  const rest = await moveHostRest(t.env);
  assertEquals(rest.warnings, []);
  assertEquals(rest.moved, [
    `${t.sysctl.from} → ${t.sysctl.to}`,
    "network lan: bridge nox0 → vm0, nft table nox_lan → vm_lan, unit nox-net@lan.service → vm-net@lan.service",
    "VM down: nox-vm@down → vm@down",
    "VM up: runs on nox-vm@up until it stops; vm@up starts it from now on",
  ]);
  assertEquals(t.h.links.get("tap-up")?.master, "vm0");
  assertEquals(t.h.units.get("nox-vm@up.service"), {
    active: true,
    enabled: false,
  });
  assertEquals(t.h.units.get("vm@up.service")?.enabled, true);
  assertEquals(t.h.units.get("vm@down.service")?.enabled, true);
  // Only the running VM's old unit is left, until it stops: staged, nothing for install to do.
  assertEquals(await hostMovePlan(t.env), { pending: [], staged: ["up"] });
  assertEquals((await moveHostRest(t.env)).moved, []);
  t.h.unit("nox-vm@up.service").active = false;
  t.h.unit("vm@up.service").active = true;
  await moveHostRest(t.env);
  assertEquals(await planHostMove(t.env), []);
  // Again: nothing to do.
  assertEquals((await moveHostDirs(t.env)).moved, []);
  assertEquals((await moveHostRest(t.env)).moved, []);
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("hostmove: a dir move that fails part way is undone", async () => {
  const t = await oldHost();
  // The second dir's new parent is a file: it can't be made.
  await Deno.remove(`${t.root}/opt/nox`, { recursive: true });
  await Deno.mkdir(`${t.root}/opt2/nox`, { recursive: true });
  await Deno.writeTextFile(`${t.root}/blocker`, "");
  t.env.dirs = [t.data, {
    from: `${t.root}/opt2/nox`,
    to: `${t.root}/blocker/vm`,
  }];
  await assertRejects(() => moveHostDirs(t.env), Error, "undone");
  assert(!(await isLink(t.data.from)), "the data dir is back");
  await assertRejects(() => Deno.lstat(t.data.to));
  assertEquals(
    await Deno.readTextFile(`${t.data.from}/vms/up/disk.raw`),
    "disk",
  );
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("hostmove: a dir that can't be renamed (another filesystem, like a mount point) gets the new name as a symlink to it", async () => {
  const shm = "/dev/shm";
  const t = await oldHost();
  let other: string;
  try {
    if (Deno.statSync(shm).dev === Deno.statSync(t.root).dev) return;
    other = await Deno.makeTempDir({ dir: shm });
  } catch {
    return; // no second filesystem here
  }
  const m = { from: t.data.from, to: `${other}/vm` };
  const r = await moveDir(m);
  assertEquals(r.how, "linked");
  assert(await isLink(m.to));
  assert(!(await isLink(m.from)));
  assertEquals(await Deno.readTextFile(`${m.to}/vms/up/disk.raw`), "disk");
  assertEquals(await movedPath(m.from, [m]), m.to);
  await Deno.remove(other, { recursive: true });
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("hostmove: storageDir at the old data dir becomes the new one once moved", async () => {
  const t = await oldHost();
  assertEquals(await movedPath(t.data.from, [t.data]), null, "not moved yet");
  await moveHostDirs(t.env);
  assertEquals(await movedPath(t.data.from, [t.data]), t.data.to);
  assertEquals(await movedPath(`${t.data.from}/`, [t.data]), t.data.to);
  assertEquals(await movedPath("/srv/disks", [t.data]), null);
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("hostmove: networks wait for a nox-host that can apply them; VM units still move", async () => {
  const t = await oldHost();
  t.setCanNat(false);
  await moveHostDirs(t.env);
  const rest = await moveHostRest(t.env);
  assert(
    rest.warnings[0].startsWith(
      "network lan not moved: nox-host can't apply NAT networks",
    ),
  );
  assert(t.h.links.has("nox0"));
  assert(rest.moved.includes("VM down: nox-vm@down → vm@down"));
  t.setCanNat(true);
  assert(
    (await moveHostRest(t.env)).moved.some((l) => l.startsWith("network lan:")),
  );
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("hostmove: a network move that fails is undone and stops the move", async () => {
  const t = await oldHost();
  await moveHostDirs(t.env);
  t.h.failOn = ["systemctl start vm-net@lan.service"];
  await assertRejects(() => moveHostRest(t.env), Error, "undone");
  assertEquals(t.h.links.get("nox0"), { up: true, altnames: [] });
  assertEquals([...t.h.tables], ["nox_lan"]);
  assertEquals(t.h.units.get("nox-net@lan.service"), {
    active: true,
    enabled: true,
  });
  // The VMs' units come after the networks: untouched.
  assertEquals(await t.env.supervisor.oldUnits(), ["down", "up"]);
  await Deno.remove(t.root, { recursive: true });
});
