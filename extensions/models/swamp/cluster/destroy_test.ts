// How the Hub's own machine is told from a cluster's, without a machine:
// destroy: and scale: scenarios hold the rest.
import assert from "node:assert/strict";
import type { Machine, SshTarget } from "../../provider/contract/contract.ts";
import { lastBackup } from "./destroy.ts";
import { type HubMachine, localAddresses, lookAt } from "./machines.ts";
import type { Context } from "./provider.ts";

const hub: HubMachine = {
  digest: "a".repeat(64),
  addresses: new Set(["192.0.2.10", "2001:db8::10"]),
  hostKeys: new Set(["ssh-ed25519 AAAAhub"]),
};
const machine = (patch: Partial<Machine> = {}): Machine => ({
  identity: {
    environment: "sandbox",
    cluster: "dev",
    role: "serve",
    pool: "serve",
    ordinal: 0,
  },
  name: "sandbox-dev-serve",
  state: "running",
  providerId: "vm-1",
  addresses: ["192.0.2.20"],
  ...patch,
});
const target = (address: string, hostKey = "ssh-ed25519 AAAAother") =>
  ({ address, hostKey }) as SshTarget;
/** Nothing answers over SSH. */
const silent: Context = {
  runModel: () => Promise.resolve({ ok: false, error: { message: "no" } }),
  readModelData: () => Promise.resolve([]),
};

Deno.test("destroy: a silent machine is held to its addresses and host key", async () => {
  const is = async (m: Machine, saved: SshTarget | null = null) =>
    (await lookAt(hub, silent, m, saved)).hub;
  assert.equal(await is(machine()), false);
  // What the provider says, what its target says, and what the journal does.
  assert(await is(machine({ addresses: ["192.0.2.20", "192.0.2.10"] })));
  assert(await is(machine({ addresses: ["2001:db8::10"] })));
  assert(await is(machine({ ssh: target("192.0.2.10") })));
  assert(await is(machine(), target("192.0.2.10")));
  assert(await is(machine(), target("192.0.2.30", "ssh-ed25519 AAAAhub")));
  assert(await is(machine({ state: "stopped" }), target("192.0.2.10")));
  assert.equal(await is(machine(), target("192.0.2.30")), false);
});

Deno.test("destroy: what a machine says of itself outweighs a shared address", async () => {
  const m = machine({
    addresses: ["192.0.2.20", "192.0.2.10"],
    ssh: target("192.0.2.20", "ssh-ed25519 AAAAhub"),
  });
  const look = (says: string | null) =>
    lookAt(
      hub,
      silent,
      m,
      target("192.0.2.10"),
      () => says ? Promise.resolve(says) : Promise.reject(new Error("silent")),
    );
  assert.deepEqual(await look("b".repeat(64)), { hub: false, answers: true });
  assert.deepEqual(await look(hub.digest), { hub: true, answers: true });
  assert.deepEqual(await look(null), { hub: true, answers: false });
});

Deno.test("destroy: the Hub's addresses, without its loopback ones", () => {
  const trie = [
    "Main:",
    "  +-- 0.0.0.0/0 3 0 5",
    "     |-- 0.0.0.0",
    "        /0 universe UNICAST",
    "           |-- 127.0.0.1",
    "              /32 host LOCAL",
    "        |-- 192.0.2.0",
    "           /24 link UNICAST",
    "        |-- 192.0.2.10",
    "           /32 host LOCAL",
    "        |-- 192.0.2.255",
    "           /32 link BROADCAST",
  ].join("\n");
  const inet6 = "20010db8000000000000000000000010 02 40 00 80     eth0\n" +
    "00000000000000000000000000000001 01 80 10 80       lo\n";
  assert.deepEqual(localAddresses(trie, inet6), [
    "192.0.2.10",
    "2001:db8::10",
  ]);
});

Deno.test("destroy: a last backup is taken again while the member still runs", () => {
  type Args = Parameters<typeof lastBackup>;
  const s = {
    initialization: "ready",
    memberId: "m-1",
    finalBackup: "b-1",
  } as Args[0];
  const found = (answers: boolean, action: "remove" | "none") =>
    ({
      answers,
      member: { action },
      files: [{ id: "b-1" }],
      machines: [{ role: "serve", action: "delete" }],
    }) as unknown as Args[1];
  const of = (f: Args[1], patch = {}, wanted = true) =>
    lastBackup({ ...s, ...patch }, f, wanted);
  assert.equal(of(found(true, "remove")).final.action, "take");
  assert.equal(of(found(true, "none")).final.action, "taken");
  assert.equal(of(found(false, "remove")).final.action, "taken");
  // None yet, and none to be had: refused, unless it was not asked for.
  const none = { finalBackup: undefined };
  assert.match(
    of(found(false, "remove"), none).refusal!,
    /the member does not answer/,
  );
  assert.equal(of(found(false, "remove"), none, false).refusal, undefined);
  assert.match(
    of(found(true, "remove"), { restoring: {} }).refusal!,
    /a restore is open/,
  );
  const upgrading = { upgrading: {} };
  assert.match(
    of(found(true, "remove"), upgrading).refusal!,
    /an upgrade is open/,
  );
  // A cluster stuck in one can still go, without a last backup.
  assert.equal(of(found(true, "remove"), upgrading, false).refusal, undefined);
});
