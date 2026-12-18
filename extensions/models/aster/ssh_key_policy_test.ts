import assert from "node:assert/strict";
import { model } from "./ssh_key_policy.ts";
import { recorder } from "./own_types_fixture.ts";

const policy = {
  scope: "cluster",
  algorithm: "ed25519",
  vaultRef: "aster-vault-ssh-keys",
  keyPattern: "ssh-{environment}-{cluster}",
};

Deno.test("ssh-key-policy records the per-cluster policy", async () => {
  const { context, written } = recorder(policy);
  await model.methods.record.execute({}, context);
  assert.deepEqual(written, [{ spec: "policy", name: "policy", data: policy }]);
});

Deno.test("ssh-key-policy refuses other scopes, algorithms and patterns", async () => {
  for (
    const bad of [
      { ...policy, scope: "machine" },
      { ...policy, algorithm: "rsa" },
      { ...policy, keyPattern: "ssh-{environment}" },
      { ...policy, keyPattern: "ssh-{cluster}-{host}" },
      { ...policy, key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    ]
  ) {
    const { context, written } = recorder(bad);
    await assert.rejects(model.methods.record.execute({}, context));
    assert.deepEqual(written, []);
  }
});
