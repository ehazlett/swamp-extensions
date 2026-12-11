import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type LbStateLike,
  lbStatusChanged,
  type MemberLike,
  overlayDue,
  parseLinks,
  parseWgAllDump,
} from "./hostwatch.ts";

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

const lb = (): LbStateLike => ({
  name: "shop",
  vm: "lb-shop",
  configHash: "H",
  serving: true,
  reloadError: null,
  gatewayVersion: "1.2.0",
  pools: [{
    name: "web",
    backends: [{ address: "10.0.0.5:80", healthy: true }, {
      address: "10.0.0.6:80",
      healthy: true,
    }],
  }],
  listeners: [{ name: "pg", error: null }],
});
// deno-lint-ignore no-explicit-any
const report = (o: Record<string, any> = {}): any => ({
  version: "1.2.0",
  role: "lb",
  config: "H",
  loadedAt: "",
  pools: [{
    name: "web",
    total: 9,
    backends: [
      { address: "10.0.0.5:80", healthy: true, active: 3, total: 90 },
      { address: "10.0.0.6:80", healthy: true, active: 1, total: 70 },
    ],
  }],
  listeners: [{
    name: "pg",
    protocol: "tcp",
    listen: ":5432",
    pool: "pg",
    active: 2,
    total: 5,
    bytesIn: 10,
    bytesOut: 20,
  }],
  ...o,
});

Deno.test("lbStatusChanged: traffic alone isn't a change; health, serving, errors and version are", () => {
  assertEquals(lbStatusChanged(lb(), report()), false);
  const down = report();
  down.pools[0].backends[1].healthy = false;
  assertEquals(lbStatusChanged(lb(), down), true);
  assertEquals(
    lbStatusChanged(lb(), report({ config: "OLD" })),
    true,
    "not serving its config",
  );
  assertEquals(
    lbStatusChanged(lb(), report({ reloadError: "bad route" })),
    true,
  );
  assertEquals(lbStatusChanged(lb(), report({ version: "1.3.0" })), true);
  const lerr = report();
  lerr.listeners[0].error = "address in use";
  assertEquals(lbStatusChanged(lb(), lerr), true);
  assertEquals(
    lbStatusChanged(lb(), null),
    true,
    "no answer: it isn't serving",
  );
});
