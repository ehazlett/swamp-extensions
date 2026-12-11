import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parsePublicKey, renderAuthorizedKeys } from "./authkeys.ts";
import { generateSshKeypair } from "../../_lib/host/sshkey.ts";
import { keysDueByChange, keysHash } from "./vmstatus.ts";

const now = Date.parse("2026-11-14T12:00:00Z");
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

async function world() {
  const con = (await generateSshKeypair("nox-console@vm")).publicKey;
  const alice = {
    label: "alice",
    ...(await parsePublicKey(
      (await generateSshKeypair("alice@laptop")).publicKey,
    )),
    addedAt: ago(500),
    addedBy: null,
  };
  const keys = [alice];
  const hash = await keysHash(con, keys);
  const record = {
    keys,
    loginUser: "debian",
    status: "in-sync" as string,
    desiredHash: hash,
    appliedHash: hash as string | null,
    appliedAt: ago(30),
    checkedAt: ago(30),
    driftFixedAt: null,
    unmanagedKeys: 0,
    lastError: null as string | null,
  };
  // What the guest has after nox's last write.
  const guest = await renderAuthorizedKeys(
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOw7Ql0tqmQbM7xZ4BqUK3o8Yc1wq1bZ0JfIo9z0aXyZ hand-added\n",
    con,
    keys,
  );
  return { con, record, guest };
}

Deno.test("keysDueByChange: nothing to do when the guest has what nox wrote, however long ago", async () => {
  const w = await world();
  w.record.checkedAt = ago(600);
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(w.guest), now),
    false,
  );
  // nox's rendering is stable: what it wrote reads back as in sync.
  assertEquals(
    await renderAuthorizedKeys(w.guest, w.con, w.record.keys),
    w.guest,
  );
});

Deno.test("keysDueByChange: a hand edit of nox's section, or the file gone, is due", async () => {
  const w = await world();
  const edited = w.guest.replace(/\n(ssh-ed25519 \S+ alice)\n/, "\n");
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(edited), now),
    true,
  );
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(null), now),
    true,
  );
  // A key added outside the section is the user's: not due.
  assertEquals(
    await keysDueByChange(
      w.con,
      w.record,
      () => Promise.resolve("ssh-rsa AAAAB3Nza extra\n" + w.guest),
      now,
    ),
    false,
  );
});

Deno.test("keysDueByChange: changed keys are due; a guest that can't be read falls back to hourly", async () => {
  const w = await world();
  w.record.appliedHash = "old";
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(w.guest), now),
    true,
  );
  const v = await world();
  const unreadable = () => Promise.resolve(undefined);
  assertEquals(
    await keysDueByChange(v.con, v.record, unreadable, now),
    false,
    "checked 30 min ago",
  );
  v.record.checkedAt = ago(61);
  assertEquals(await keysDueByChange(v.con, v.record, unreadable, now), true);
  assertEquals(
    await keysDueByChange(
      v.con,
      v.record,
      () => Promise.reject(new Error("agent too old")),
      now,
    ),
    true,
    "a failed read counts as unreadable",
  );
});

Deno.test("keysDueByChange: a failed sync is retried hourly for the same keys, at once for new ones", async () => {
  const w = await world();
  w.record.status = "error";
  w.record.lastError = "the console key is not accepted";
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(w.guest), now),
    false,
  );
  w.record.checkedAt = ago(61);
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(w.guest), now),
    true,
  );
  w.record.checkedAt = ago(1);
  w.record.desiredHash = "keys-before-a-change";
  assertEquals(
    await keysDueByChange(w.con, w.record, () => Promise.resolve(w.guest), now),
    true,
  );
});
