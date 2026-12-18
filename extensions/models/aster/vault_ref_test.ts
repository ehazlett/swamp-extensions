import assert from "node:assert/strict";
import { model } from "./vault_ref.ts";
import { recorder } from "./own_types_fixture.ts";

Deno.test("vault-ref records whether its vault exists, never a value", async () => {
  for (
    const [vaults, exists] of [[["aster"], true], [["other"], false]] as const
  ) {
    const { context, written } = recorder(
      { purpose: "ssh-keys", vault: "aster" },
      [...vaults],
    );
    await model.methods.check.execute({}, context);
    const data = written[0].data as Record<string, unknown>;
    assert.equal(written[0].spec, "vaultRef");
    assert.equal(data.exists, exists);
    assert.deepEqual(Object.keys(data).sort(), [
      "checkedAt",
      "exists",
      "purpose",
      "vault",
    ]);
  }
});

Deno.test("vault-ref says unknown where there is no vault service", async () => {
  const { context, written } = recorder({ purpose: "join-tokens", vault: "v" });
  await model.methods.check.execute({}, context);
  assert.equal((written[0].data as { exists: unknown }).exists, null);
});

Deno.test("vault-ref refuses an unknown purpose", async () => {
  const { context, written } = recorder({ purpose: "other", vault: "v" }, []);
  await assert.rejects(model.methods.check.execute({}, context));
  assert.deepEqual(written, []);
});
