import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { behavior } from "./cloud-hypervisor.ts";
import { emptyMigration } from "./_lib/migrate.ts";

Deno.test("migration protects the receiver token and refuses missing or malformed sender credentials", () => {
  assertEquals(behavior.type, "@ehazlett/vm/cloud-hypervisor");
  const { migration } = behavior.resources;
  const send = behavior.methods.migrateOut.arguments;
  assertEquals(migration.vaultName, "vm-keys");
  assert(migration.schema.shape.token.meta()?.sensitive);
  assert(send.shape.token.meta()?.sensitive);
  const incoming = migration.schema.parse({
    ...emptyMigration("incoming"),
    address: "host.example.org:1234",
    fingerprint: "a".repeat(64),
    token: "b".repeat(64),
  });
  assertEquals(send.parse(incoming).token, incoming.token);
  for (const token of [null, undefined, "bad"]) {
    assert(!send.safeParse({ ...incoming, token }).success);
  }
});
