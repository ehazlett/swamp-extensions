/** Run inside the sandbox: it must be isolated, unprivileged and loopback-only. */
import assert from "node:assert/strict";
import { insideSandbox, Sshd } from "./ssh_harness.ts";

assert(insideSandbox());
const id = await new Deno.Command("id", { args: ["-u"] }).output();
assert.notEqual(
  new TextDecoder().decode(id.stdout).trim(),
  "0",
  "the sandbox is not root",
);
// /proc/net/dev lists this network namespace's interfaces, after two headers.
const listed = await new Deno.Command("cat", { args: ["/proc/net/dev"] })
  .output();
assert.deepEqual(
  new TextDecoder().decode(listed.stdout).trim().split("\n").slice(2).map((
    line,
  ) => line.split(":")[0].trim()),
  ["lo"],
  "loopback is the only interface",
);
// The host file system is read-only; only the sandbox directory is writable.
const home = Deno.env.get("HOME")!;
assert(home.startsWith(Deno.env.get("TMPDIR")!));
for (const path of ["/var/tmp/ssh-harness-probe", "/run/sshd/probe"]) {
  const made = await new Deno.Command("touch", { args: [path], stderr: "null" })
    .output();
  if (path.startsWith("/run/")) assert(made.success, "/run is the sandbox's");
  else assert(!made.success, "the host is read-only");
}
// It is a tmpfs, unless the caller asked for the disk.
const kind = await new Deno.Command("stat", {
  args: ["-f", "-c", "%T", Deno.env.get("TMPDIR")!],
}).output();
assert.equal(
  new TextDecoder().decode(kind.stdout).trim() === "tmpfs",
  Deno.args[0] !== "disk",
);
const sshd = await Sshd.start(Deno.env.get("TMPDIR")!);
try {
  const key = await sshd.authorize();
  assert.deepEqual(await sshd.authorizedKeys(), [key.publicKey]);
  assert.deepEqual(await sshd.accepted(), []);
} finally {
  await sshd.stop();
}
console.log("ok");
