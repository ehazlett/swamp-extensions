// The remote half of a delivery, run here with /bin/sh and no SSH. A member
// cannot be given a foreign owner or a root login in the sandbox, so `id`,
// `stat` and `runuser` are shims on PATH for those cases. Everything else of
// deliver.ts is tested over SSH: see deliver_scenarios.ts.
import { linux } from "../test_plan.ts";
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { remoteCommand, remoteScript } from "./deliver.ts";
import { bytes, digest } from "./state.ts";

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const me = text(
  (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
).trim();

const shims: Record<string, string> = {
  // FAKE_USER and FAKE_UID are who the script believes it is.
  id: `#!/bin/sh
case $1 in
  -un) echo "\${FAKE_USER:-${me}}" ;;
  -u) echo "\${FAKE_UID:-1000}" ;;
esac
`,
  // FAKE_DIR_OWNER and FAKE_FILE_OWNER replace the owner stat reports.
  stat: `#!/bin/sh
for last; do :; done
out=$(/usr/bin/stat "$@") || exit 1
if [ -d "$last" ]; then fake=\${FAKE_DIR_OWNER:-}; else fake=\${FAKE_FILE_OWNER:-}; fi
case $last in */.deliver.*) fake= ;; esac
if [ -n "$fake" ]; then echo "$fake \${out#* }"; else echo "$out"; fi
`,
  // runuser -u <owner> -- <command>: note the owner, become it.
  runuser: `#!/bin/sh
echo "$2" > "$RUNUSER_LOG"
owner=$2
shift 3
FAKE_USER=$owner FAKE_UID=1000 exec "$@"
`,
};

async function rig() {
  const base = await Deno.makeTempDir({ prefix: "deliver-test-" });
  const bin = base + "/bin";
  await Deno.mkdir(bin);
  for (const [name, source] of Object.entries(shims)) {
    await Deno.writeTextFile(bin + "/" + name, source, { mode: 0o755 });
  }
  const dir = await Deno.realPath(base) + "/root";
  await Deno.mkdir(dir, { mode: 0o700 });
  return { base, bin, dir, log: base + "/runuser.log" };
}

async function script(
  r: Awaited<ReturnType<typeof rig>>,
  name: string,
  stdin: string,
  env: Record<string, string> = {},
  owner = me,
) {
  const child = new Deno.Command("/bin/sh", {
    args: ["-c", 'eval "$0"', remoteScript, r.dir, name, owner],
    env: {
      PATH: r.bin + ":" + Deno.env.get("PATH"),
      RUNUSER_LOG: r.log,
      ...env,
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(bytes(stdin)).catch(() => {});
  await writer.close().catch(() => {});
  const out = await child.output();
  return { code: out.code, lines: text(out.stdout).trim().split("\n") };
}

const names = async (dir: string) =>
  (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();

Deno.test("the script writes, reports the digest and renames on commit", {
  ignore: !linux,
}, async () => {
  const r = await rig();
  try {
    const run = await script(r, "token", "5\nhellocommit\n");
    assertEquals(run.lines, [
      "swamp-deliver ready",
      "swamp-deliver wrote " + await digest(bytes("hello")),
      "swamp-deliver done",
    ]);
    assertEquals(run.code, 0);
    assertEquals(await Deno.readTextFile(r.dir + "/token"), "hello");
    assertEquals((await Deno.stat(r.dir + "/token")).mode! & 0o777, 0o600);
    assertEquals(await names(r.dir), ["token"]);
  } finally {
    await Deno.remove(r.base, { recursive: true });
  }
});

Deno.test("without commit the script leaves the old file and no temporary one", async () => {
  const r = await rig();
  try {
    await Deno.writeTextFile(r.dir + "/token", "old", { mode: 0o600 });
    for (const stdin of ["5\nhello", "5\nhellono\n", "5\nhel", "x\n"]) {
      const run = await script(r, "token", stdin);
      assert(run.code !== 0);
      assert(!run.lines.includes("swamp-deliver done"));
      assertEquals(await Deno.readTextFile(r.dir + "/token"), "old");
      assertEquals(await names(r.dir), ["token"]);
    }
  } finally {
    await Deno.remove(r.base, { recursive: true });
  }
});

Deno.test("the script refuses a directory or a file with a foreign owner", {
  ignore: !linux,
}, async () => {
  const r = await rig();
  try {
    const dir = await script(r, "token", "5\nhellocommit\n", {
      FAKE_DIR_OWNER: "mallory",
    });
    assertEquals(dir.lines, ["swamp-deliver refused directory"]);
    assertEquals(dir.code, 3);
    assertEquals(await names(r.dir), []);
    await Deno.writeTextFile(r.dir + "/token", "old", { mode: 0o600 });
    const file = await script(r, "token", "5\nhellocommit\n", {
      FAKE_FILE_OWNER: "mallory",
    });
    assertEquals(file.lines, ["swamp-deliver refused file"]);
    assertEquals(await Deno.readTextFile(r.dir + "/token"), "old");
    assertEquals(await names(r.dir), ["token"]);
  } finally {
    await Deno.remove(r.base, { recursive: true });
  }
});

Deno.test("as root for another owner the script runs itself as the owner", {
  ignore: !linux,
}, async () => {
  const r = await rig();
  try {
    const run = await script(r, "token", "5\nhellocommit\n", {
      FAKE_USER: "root",
      FAKE_UID: "0",
    });
    assertEquals(run.lines.at(-1), "swamp-deliver done");
    assertEquals((await Deno.readTextFile(r.log)).trim(), me);
    assertEquals(await Deno.readTextFile(r.dir + "/token"), "hello");
  } finally {
    await Deno.remove(r.base, { recursive: true });
  }
});

Deno.test("the script refuses a login that is neither the owner nor root", async () => {
  const r = await rig();
  try {
    const run = await script(r, "token", "5\nhellocommit\n", {
      FAKE_USER: "mallory",
    });
    assertEquals(run.lines, ["swamp-deliver refused user"]);
    assertEquals(await names(r.dir), []);
  } finally {
    await Deno.remove(r.base, { recursive: true });
  }
});

Deno.test("the remote command holds the script and the destination, quoted", () => {
  assert(!remoteScript.includes("'"));
  assertEquals(
    remoteCommand("/var/lib/swamp-serve/join", "swamp"),
    "/bin/sh -c 'eval \"$0\"' '" + remoteScript +
      "' '/var/lib/swamp-serve' 'join' 'swamp'",
  );
  // With sudo it starts as root, and the script itself runs as the owner.
  assertEquals(
    remoteCommand("/var/lib/swamp-serve/join", "swamp", true),
    "sudo -n -- " + remoteCommand("/var/lib/swamp-serve/join", "swamp"),
  );
});
