import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type MemberLike,
  overlayDue,
  parseLinks,
  parseWgAllDump,
} from "./_lib/watch.ts";

const ifaces = (net: string) => ({
  bridge: `rz-${net}`,
  wg: `rzw-${net}`,
  dnsUnit: `rhizome-${net}-dns.service`,
  freshSeconds: 300,
});
const now = 1_800_000_000;

function world() {
  const members: MemberLike[] = [
    {
      network: "apps",
      worker: "h1",
      publicKey: "K1",
      up: true,
      dns: true,
      peers: [{ worker: "h2", fresh: true }],
      ifaces: ifaces("apps"),
    },
    {
      network: "apps",
      worker: "h2",
      publicKey: "K2",
      up: true,
      dns: true,
      peers: [{ worker: "h1", fresh: true }],
      ifaces: ifaces("apps"),
    },
    {
      network: "lab",
      worker: "h1",
      publicKey: "L1",
      up: true,
      dns: true,
      peers: [],
      ifaces: ifaces("lab"),
    },
  ];
  const facts = {
    links: parseLinks(
      "1: lo: <LOOPBACK>\n7: rz-apps: <BROADCAST,UP>\n8: rzw-apps: <POINTOPOINT>\n9: rz-lab: <BROADCAST>\n12: noxt1@if3: <BROADCAST>",
    ),
    handshakes: parseWgAllDump(
      `rzw-apps\tPRIV\tK1\t51820\toff\nrzw-apps\tK2\t(none)\t10.0.0.2:51820\t10.250.0.0/24\t${
        now - 60
      }\t100\t200\toff\n`,
    ),
    activeUnits: new Set([
      "rhizome-apps-dns.service",
      "rhizome-lab-dns.service",
    ]),
    nowSeconds: now,
  };
  return { members, facts };
}

Deno.test("parseLinks and parseWgAllDump read names and each peer's handshake", () => {
  const { facts } = world();
  assertEquals([...facts.links].sort(), [
    "lo",
    "noxt1",
    "rz-apps",
    "rz-lab",
    "rzw-apps",
  ]);
  assertEquals([...facts.handshakes], [["rzw-apps K2", now - 60]]);
});

Deno.test("overlayDue: nothing when this host's links match its records", () => {
  const { members, facts } = world();
  assertEquals(overlayDue("h1", members, facts), []);
});

Deno.test("overlayDue: a peer's handshake going stale, a bridge gone or DNS down makes that network due", () => {
  let w = world();
  w.facts.nowSeconds = now + 600; // the last handshake is now 660 s old
  assertEquals(overlayDue("h1", w.members, w.facts), ["apps"]);
  w = world();
  w.facts.links.delete("rz-lab");
  assertEquals(overlayDue("h1", w.members, w.facts), ["lab"]);
  w = world();
  w.facts.activeUnits.delete("rhizome-apps-dns.service");
  assertEquals(overlayDue("h1", w.members, w.facts), ["apps"]);
});

Deno.test("overlayDue: a stale record catching up is due too, and a record without ifaces is due once", () => {
  const w = world();
  w.members[0].peers = [{ worker: "h2", fresh: false }]; // the handshake came back
  delete w.members[2].ifaces;
  assertEquals(overlayDue("h1", w.members, w.facts), ["apps", "lab"]);
  assertEquals(
    overlayDue("h3", w.members, w.facts),
    [],
    "only this host's memberships",
  );
});

// ---- @ehazlett/network/overlay/watch check: reads the host once, records what's due

import { behavior as watch, dueHere } from "./watch.ts";
import type { Runner } from "./_lib/exec.ts";

function watchCtx(worker: string, writes: Record<string, unknown>[] = []) {
  const { members } = world();
  const calls: string[] = [];
  const out: Record<string, string> = {
    ip:
      "7: rz-apps: <BROADCAST,UP>\n8: rzw-apps: <POINTOPOINT>\n9: rz-lab: <BROADCAST>",
    wg: `rzw-apps\tK2\t(none)\t10.0.0.2:51820\t10.250.0.0/24\t${
      now - 60
    }\t100\t200\toff\n`,
    // rhizome-apps-dns is down
    systemctl: "inactive\nactive\n",
  };
  const runner: Runner = {
    run: (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return Promise.resolve({ code: 0, stdout: out[cmd] ?? "", stderr: "" });
    },
  };
  const ctx = {
    globalArgs: { worker },
    definition: { name: `overlay-watch-${worker}` },
    logger: { info() {} },
    writeResource: (
      _s: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      writes.push(data);
      return Promise.resolve({ name });
    },
    queryData: () =>
      Promise.resolve([...members.map((m) => ({ attributes: m })), {
        attributes: { junk: true },
      }]),
    _runner: runner,
    _now: () => now * 1000,
  };
  return { ctx, calls };
}

Deno.test("overlay watch: reads links, handshakes and DNS units once and lists this host's networks out of date", async () => {
  const { ctx, calls } = watchCtx("h1");
  assertEquals(await dueHere(ctx), ["apps"]);
  assertEquals(calls, [
    "systemctl is-active rhizome-apps-dns.service rhizome-lab-dns.service",
    "ip -o link show",
    "wg show all dump",
  ]);
});

Deno.test("overlay watch: a host with no memberships runs nothing; check records the due list", async () => {
  const none = watchCtx("h9");
  assertEquals(await dueHere(none.ctx), []);
  assertEquals(none.calls, []);
  const writes: Record<string, unknown>[] = [];
  const { ctx } = watchCtx("h1", writes);
  await watch.methods.check.execute({} as Record<string, never>, ctx);
  assertEquals(writes, [{
    worker: "h1",
    networks: ["apps"],
    checkedAt: new Date(now * 1000).toISOString(),
  }]);
  watch.resources.due.schema.parse(writes[0]);
  assertEquals(watch.type, "@ehazlett/network/overlay/watch");
  assertEquals(watch.upgrades.at(-1)?.toVersion, watch.version);
});
