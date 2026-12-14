import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { generateSshKeypair } from "../_lib/host/sshkey.ts";
import { fakeCtx } from "./_lib/context_testing.ts";
import { behavior } from "./ssh-key.ts";

Deno.test("saving and sharing a key preserves its identity and refuses replacement", async () => {
  const { ctx, store } = fakeCtx("key-1", {});
  const { save, share, delete: remove } = behavior.methods;
  const key = await generateSshKeypair("alice");
  const args = save.arguments.parse({
    name: "laptop",
    owner: "alice",
    by: "alice",
    publicKey: key.publicKey,
  });
  await save.execute(args, ctx);
  const read = () =>
    behavior.resources.key.schema.parse(store.get("key")?.data);
  const saved = read();
  assertEquals(saved.fingerprint, key.fingerprint);
  assertEquals(saved.shared, false);
  await share.execute({ by: "alice", shared: true }, ctx);
  const shared = read();
  assertEquals(shared, { ...saved, shared: true, updatedAt: shared.updatedAt });
  const other = await generateSshKeypair("other");
  await assertRejects(
    () => save.execute({ ...args, publicKey: other.publicKey }, ctx),
    Error,
    "make a new key",
  );
  assertEquals(read(), shared);
  await remove.execute({ by: "alice" }, ctx);
  await assertRejects(
    () => share.execute({ by: "alice", shared: true }, ctx),
    Error,
    "does not exist",
  );
});
