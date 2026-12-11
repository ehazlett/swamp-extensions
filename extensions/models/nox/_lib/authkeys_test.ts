import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  BEGIN,
  END,
  keyLine,
  parsePublicKey,
  renderAuthorizedKeys,
  splitSection,
  unmanagedKeys,
} from "./authkeys.ts";
import { generateSshKeypair } from "../../_lib/host/sshkey.ts";
import { sshArgs } from "./guestssh.ts";
import { initialKeys, keysHash } from "../cloud-hypervisor.ts";

async function key(c: string) {
  const k = await generateSshKeypair(c);
  return { ...k, line: k.publicKey };
}

Deno.test("authkeys: first sync adopts cloud-init's copies into the section", async () => {
  const con = await key("nox-console@vm");
  const a = await key("alice@laptop");
  const other = await key("hand-added");
  // What cloud-init writes at first boot, plus one key added by hand in the guest.
  const before = `${a.line}\n${con.line}\n# a note\n${other.line}\n`;
  const ma = { label: "alice", ...(await parsePublicKey(a.line)) };
  const out = await renderAuthorizedKeys(before, con.line, [ma]);
  const { managed, outside } = splitSection(out);
  assertEquals(outside, ["# a note", other.line]);
  assertEquals(managed, [con.line, keyLine(ma)]);
  assert(keyLine(ma).endsWith(" alice"));
  assertEquals(await unmanagedKeys(out), [other.fingerprint]);
  // Idempotent.
  assertEquals(await renderAuthorizedKeys(out, con.line, [ma]), out);
});

Deno.test("authkeys: removing a key drops it, and edits inside the section are undone", async () => {
  const con = await key("nox-console@vm");
  const a = await key("a");
  const b = await key("b");
  const ka = { label: "a", ...(await parsePublicKey(a.line)) };
  const kb = { label: "b", ...(await parsePublicKey(b.line)) };
  const both = await renderAuthorizedKeys("", con.line, [ka, kb]);
  const onlyA = await renderAuthorizedKeys(both, con.line, [ka]);
  assert(!onlyA.includes(b.line.split(" ")[1]));
  // Someone deletes the console key line in the guest; it comes back.
  const tampered = onlyA.replace(con.line + "\n", "");
  assertEquals(await renderAuthorizedKeys(tampered, con.line, [ka]), onlyA);
  // A missing END marker: treat the file as unmanaged, don't lose lines.
  const broken = `${b.line}\n${BEGIN}\n${a.line}\n`;
  const fixed = await renderAuthorizedKeys(broken, con.line, [ka]);
  assertEquals(
    fixed.split("\n").filter((l) => l === BEGIN || l === END).length,
    2,
  );
  assert(fixed.startsWith(b.line + "\n"));
});

Deno.test("authkeys: public key parsing", async () => {
  const a = await key("x");
  const p = await parsePublicKey(`  ${a.line}  `);
  assertEquals(p.fingerprint, a.fingerprint);
  assertEquals(p.publicKey.split(" ").length, 2);
  await assertRejects(() => parsePublicKey(a.privateKey), Error);
  await assertRejects(
    () => parsePublicKey("ssh-rsa " + a.line.split(" ")[1]),
    Error,
    "does not match",
  );
  await assertRejects(
    () => parsePublicKey(`${a.line}\n${a.line}`),
    Error,
    "exactly one",
  );
  await assertRejects(() => parsePublicKey("ssh-ed25519 !!!"), Error);
});

Deno.test("keys: initial keys skip the console key and duplicates, labels are unique", async () => {
  const con = await key("nox-console@vm");
  const a = await key("me@host");
  const b = await key("me@host");
  const ks = await initialKeys(
    [
      a.line,
      con.line,
      a.line,
      b.line,
      "junk",
      `${b.line.split(" ").slice(0, 2).join(" ")}`,
    ],
    con.line,
    "t",
  );
  assertEquals(ks.map((k) => k.label), ["me@host", "me@host-2"]);
  assertEquals(ks[0].fingerprint, a.fingerprint);
  const h1 = await keysHash(con.line, ks);
  assertEquals(await keysHash(con.line, ks), h1);
  assert(h1 !== await keysHash(con.line, ks.slice(1)));
});

Deno.test("guestssh: host key pinned per VM, batch mode", () => {
  const a = sshArgs("/agent.sock", {
    ip: "10.0.0.2",
    user: "ubuntu",
    knownHosts: "/vm/known_hosts",
  }, "true");
  assert(a.includes("StrictHostKeyChecking=accept-new"));
  assert(a.includes("UserKnownHostsFile=/vm/known_hosts"));
  assert(a.includes("BatchMode=yes"));
  assert(
    a.includes("IdentityAgent=/agent.sock") && a.includes("IdentityFile=none"),
  );
  assertEquals(a.slice(-2), ["ubuntu@10.0.0.2", "true"]);
});

Deno.test("ssh-key: save keeps material fixed, updates name/sharing", async () => {
  const { savedKey } = await import("../ssh-key.ts");
  const a = await key("me@laptop");
  const b = await key("other");
  const k1 = await savedKey("sshkey-1", null, {
    name: "laptop",
    owner: "alice",
    shared: false,
    publicKey: a.line,
    generated: true,
    by: "alice",
  }, "t1");
  assertEquals(k1.publicKey.split(" ").length, 2);
  assertEquals([k1.type, k1.fingerprint, k1.generated, k1.createdAt], [
    "ssh-ed25519",
    a.fingerprint,
    true,
    "t1",
  ]);
  const k2 = await savedKey("sshkey-1", k1, {
    name: "work",
    owner: "alice",
    shared: true,
    publicKey: a.line,
    generated: false,
    by: "bob",
  }, "t2");
  assertEquals([
    k2.name,
    k2.shared,
    k2.generated,
    k2.createdAt,
    k2.createdBy,
    k2.updatedAt,
  ], ["work", true, true, "t1", "alice", "t2"]);
  await assertRejects(
    () =>
      savedKey("sshkey-1", k1, {
        name: "x",
        owner: "alice",
        shared: false,
        publicKey: b.line,
        generated: false,
        by: "alice",
      }, "t3"),
    Error,
    "already holds",
  );
});
