import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { FakeHost } from "../movehost_testing.ts";
import {
  newRootSpelling,
  SystemdSupervisor,
  unitName,
  vmOfUnit,
} from "./systemd.ts";
import type { LaunchSpec } from "./types.ts";

const OLD_DROPIN = `# Managed by @ehazlett/nox — do not edit.
[Service]
WorkingDirectory=/var/lib/nox/vms/web
ExecStartPre=/opt/nox/nox-host/nox-host vm prestart /var/lib/nox/vms/web/launch.json
ExecStart=/opt/nox/nox-host/nox-host vm run /var/lib/nox/vms/web/launch.json
ExecStop=/opt/nox/nox-host/nox-host vm stop /var/lib/nox/vms/web/launch.json
`;

/** A host with VM `web` on its old unit nox-vm@web (enabled; running or not). */
async function oldVm(running: boolean) {
  const root = await Deno.makeTempDir();
  const unitDir = `${root}/units`;
  await Deno.mkdir(`${unitDir}/nox-vm@web.service.d`, { recursive: true });
  await Deno.writeTextFile(`${unitDir}/nox-vm@.service`, "[Unit]\n");
  await Deno.writeTextFile(
    `${unitDir}/nox-vm@web.service.d/10-launch.conf`,
    OLD_DROPIN,
  );
  const hostBin = `${root}/nox-host`;
  await Deno.writeTextFile(hostBin, "");
  const h = new FakeHost(unitDir, hostBin);
  h.unit("nox-vm@web.service").active = running;
  h.unit("nox-vm@web.service").enabled = true;
  const sup = new SystemdSupervisor(h, unitDir, hostBin, () => true);
  return { root, unitDir, h, sup, hostBin };
}

const exists = async (p: string) => {
  try {
    await Deno.lstat(p);
    return true;
  } catch {
    return false;
  }
};
const handle = { kind: "systemd" as const, ref: "nox-vm@web.service" };

function spec(root: string): LaunchSpec {
  return {
    name: "web",
    workDir: `${root}/vms/web`,
    command: ["/opt/vm/cloud-hypervisor/v55.0/cloud-hypervisor"],
    launch: {
      apiSocket: `${root}/vms/web/api.sock`,
      vsockSocket: `${root}/vms/web/vsock.sock`,
      nics: [],
      disks: [],
      stopTimeoutSeconds: 30,
    },
    autostart: true,
    stopTimeoutSeconds: 30,
  };
}

Deno.test("supervisor: unit names, either prefix", () => {
  assertEquals(unitName("web"), "vm@web.service");
  assertEquals(vmOfUnit("nox-vm@web.service"), "web");
  assertEquals(vmOfUnit("vm@web.service"), "web");
  assertEquals(vmOfUnit("vm@web"), "web");
  assertEquals(
    newRootSpelling(OLD_DROPIN, () => true).includes("/opt/nox/"),
    false,
  );
  assertEquals(
    newRootSpelling(OLD_DROPIN, (p) => p === "/opt/vm").includes(
      "/var/lib/nox/vms/web",
    ),
    true,
    "only roots that exist are respelled",
  );
});

Deno.test("supervisor: a stopped VM moves to vm@ with its start at boot", async () => {
  const t = await oldVm(false);
  assertEquals(await t.sup.unitOf("web"), "nox-vm@web.service");
  assertEquals((await t.sup.moveUnit("web")).action, "moved");
  assert(!(await exists(`${t.unitDir}/nox-vm@web.service.d`)));
  assert(
    !(await exists(`${t.unitDir}/nox-vm@.service`)),
    "the old template goes with its last VM",
  );
  const conf = await Deno.readTextFile(
    `${t.unitDir}/vm@web.service.d/10-launch.conf`,
  );
  assert(
    conf.includes(
      "ExecStart=/opt/vm/nox-host/nox-host vm run /var/lib/vm/vms/web/launch.json",
    ),
  );
  assertEquals(t.h.units.get("vm@web.service")?.enabled, true);
  assertEquals(t.h.units.get("nox-vm@web.service")?.enabled, false);
  assertEquals(await t.sup.unitOf("web"), "vm@web.service");
  assertEquals(
    (await t.sup.status(handle)).autostart,
    true,
    "an old handle finds the new unit",
  );
  assertEquals(await t.sup.list(), ["web"]);
  assertEquals((await t.sup.moveUnit("web")).action, "none");
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("supervisor: a running VM stays on its old unit; boots and next starts on vm@", async () => {
  const t = await oldVm(true);
  assertEquals((await t.sup.moveUnit("web")).action, "staged");
  assertEquals(await t.sup.unitOf("web"), "nox-vm@web.service");
  assertEquals((await t.sup.status(handle)).ref, "nox-vm@web.service");
  assertEquals((await t.sup.status(handle)).state, "running");
  assertEquals(
    (await t.sup.status(handle)).autostart,
    true,
    "vm@web starts it at boot",
  );
  assertEquals(t.h.units.get("nox-vm@web.service"), {
    active: true,
    enabled: false,
  });
  assertEquals(t.h.units.get("vm@web.service")?.enabled, true);
  assertEquals(await t.sup.oldUnits(), ["web"]);
  // Stopped (any handle): stop goes to the unit it runs on.
  await t.sup.stop({ kind: "systemd", ref: unitName("web") });
  assertEquals(t.h.units.get("nox-vm@web.service")?.active, false);
  assertEquals(await t.sup.unitOf("web"), "vm@web.service");
  // Its next start moves it.
  await t.sup.start(handle);
  assertEquals(t.h.units.get("vm@web.service")?.active, true);
  assertEquals((await t.sup.status(handle)).ref, "vm@web.service");
  assert(!(await exists(`${t.unitDir}/nox-vm@web.service.d`)));
  assertEquals(await t.sup.oldUnits(), []);
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("supervisor: after a reboot the VM runs as vm@ and the old unit is cleaned up", async () => {
  const t = await oldVm(true);
  await t.sup.moveUnit("web");
  // Reboot: the old unit isn't enabled any more, the new one starts.
  t.h.unit("nox-vm@web.service").active = false;
  t.h.unit("vm@web.service").active = true;
  assertEquals(await t.sup.unitOf("web"), "vm@web.service");
  assertEquals((await t.sup.status(handle)).state, "running");
  assertEquals((await t.sup.moveUnit("web")).action, "moved");
  assert(!(await exists(`${t.unitDir}/nox-vm@web.service.d`)));
  assertEquals(t.h.units.get("vm@web.service"), {
    active: true,
    enabled: true,
  });
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("supervisor: a failed unit move is undone", async () => {
  const t = await oldVm(false);
  t.h.failOn = ["disable --quiet nox-vm@web.service"];
  await assertRejects(() => t.sup.moveUnit("web"), Error, "undone");
  assertEquals(
    await Deno.readTextFile(`${t.unitDir}/nox-vm@web.service.d/10-launch.conf`),
    OLD_DROPIN,
  );
  assert(!(await exists(`${t.unitDir}/vm@web.service.d`)));
  assertEquals(t.h.units.get("nox-vm@web.service")?.enabled, true);
  assertEquals(t.h.units.get("vm@web.service")?.enabled, false);
  assertEquals(await t.sup.unitOf("web"), "nox-vm@web.service");
  t.h.failOn = [];
  assertEquals((await t.sup.moveUnit("web")).action, "moved");
  await Deno.remove(t.root, { recursive: true });
});

Deno.test("supervisor: prepare moves a stopped VM; a running one keeps its unit, with both drop-ins", async () => {
  const stopped = await oldVm(false);
  const h1 = await stopped.sup.prepare(spec(stopped.root));
  assertEquals(h1.ref, "vm@web.service");
  assert(!(await exists(`${stopped.unitDir}/nox-vm@web.service.d`)));
  assertEquals(stopped.h.units.get("vm@web.service")?.enabled, true);
  await Deno.remove(stopped.root, { recursive: true });

  const running = await oldVm(true);
  const h2 = await running.sup.prepare(spec(running.root));
  assertEquals(h2.ref, "nox-vm@web.service");
  const oldConf = await Deno.readTextFile(
    `${running.unitDir}/nox-vm@web.service.d/10-launch.conf`,
  );
  const newConf = await Deno.readTextFile(
    `${running.unitDir}/vm@web.service.d/10-launch.conf`,
  );
  assertEquals(oldConf, newConf, "its next stop runs the new steps");
  assert(newConf.includes(`${running.hostBin} vm run`));
  assertEquals(running.h.units.get("nox-vm@web.service"), {
    active: true,
    enabled: false,
  });
  assertEquals(running.h.units.get("vm@web.service")?.enabled, true);
  await Deno.remove(running.root, { recursive: true });
});

Deno.test("supervisor: remove takes both units away", async () => {
  const t = await oldVm(true);
  await t.sup.moveUnit("web");
  await t.sup.remove(handle);
  assert(!(await exists(`${t.unitDir}/nox-vm@web.service.d`)));
  assert(!(await exists(`${t.unitDir}/vm@web.service.d`)));
  assertEquals(t.h.units.get("nox-vm@web.service")?.active, false);
  assertEquals(await t.sup.list(), []);
  await Deno.remove(t.root, { recursive: true });
});
