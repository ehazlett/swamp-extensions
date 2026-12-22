import assert from "node:assert/strict";
import {
  insideSandbox,
  keyLines,
  Repo,
  sandbox,
  settled,
  Sshd,
} from "./ssh_harness.ts";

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

Deno.test("a scan starts again when a file goes away under it, and only then", async () => {
  let runs = 0;
  const gone = () => {
    if (++runs < 3) throw new Deno.errors.NotFound("db-wal");
    return Promise.resolve(runs);
  };
  assert.equal(await settled(gone), 3);
  // Any other error, a found secret among them, stands at once.
  runs = 0;
  await assert.rejects(
    () => settled(() => Promise.reject(new Error("found " + ++runs))),
    /found 1/,
  );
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
