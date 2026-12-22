import assert from "node:assert/strict";
import { insideSandbox, keyLines, Repo, sandbox, Sshd } from "./ssh_harness.ts";

Deno.test("the sshd and the repo refuse to run outside the sandbox", async () => {
  assert(!insideSandbox());
  const dir = await Deno.makeTempDir();
  try {
    await assert.rejects(() => Sshd.start(dir), /inside sandbox/);
    await assert.rejects(() => Repo.init(dir), /inside sandbox/);
    assert.deepEqual([...Deno.readDirSync(dir)], []);
  } finally {
    await Deno.remove(dir);
  }
});

Deno.test("a key is recognized by its body lines", () => {
  const body = [
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz",
    "c2gtZWQyNTUxOQAAACB",
  ];
  const key = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...body,
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
  assert.deepEqual(keyLines(key), [body[0]]);
});

Deno.test("the sandbox has no network and leaves nothing behind", async () => {
  const before = new Set<string>();
  const tmp = Deno.env.get("TMPDIR") ?? "/tmp";
  for await (const entry of Deno.readDir(tmp)) before.add(entry.name);
  const result = await sandbox(
    new URL("./check_sandbox.ts", import.meta.url),
    Deno.env.get("SSH_HARNESS_DISK") === "1" ? ["disk"] : [],
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  for await (const entry of Deno.readDir(tmp)) {
    assert(
      before.has(entry.name) || !entry.name.startsWith("ssh-harness-"),
      "the sandbox directory was left behind",
    );
  }
});

Deno.test({
  name:
    "offline: @swamp/ssh reaches the sshd with vault keys and a pinned host key through runModel",
  async fn() {
    const result = await sandbox(new URL("./check_ssh.ts", import.meta.url));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^ok: /m);
  },
});
