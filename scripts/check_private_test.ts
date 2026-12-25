import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { find, named, personal, secrets } from "./check_private.ts";

const lines = (text: string, rules = secrets) =>
  find("f", text, rules).map((f) => f.line);

Deno.test("keys and tokens are found, their names alone are not", () => {
  const head = "-----BEGIN OPENSSH " + "PRIVATE KEY-----";
  const body = "b3BlbnNzaC1rZXktdjEA".repeat(3);
  assertEquals(lines("a\n" + head + "\n" + body), [2]);
  // As one string in code, too.
  assertEquals(lines(head + "\\n" + body), [1]);
  assertEquals(lines(head + "\n${key}"), []);
  assertEquals(lines("AKIA" + "ABCDEFGHIJKLMNOP"), [1]);
  assertEquals(lines("ghp_" + "a1".repeat(18)), [1]);
  assertEquals(lines("xoxb-" + "1234567890".repeat(2)), [1]);
  const part = "eyJ" + "a".repeat(20);
  assertEquals(lines([part, part, "b".repeat(24)].join(".")), [1]);
  assertEquals(lines("ghp_short eyJ AKIA xoxb-"), []);
});

Deno.test("names match as whole words, in any case", () => {
  const rules = named(
    "# hosts\n\nacme-core\nre:\\bbox-\\d+\\b\nacme.example\n",
  );
  assertEquals(rules.length, 3);
  assertEquals(lines("x\nACME-Core.lan\nbox-12", rules), [2, 3]);
  assertEquals(lines("acme-cores, box-x, acmeXexample", rules), []);
});

Deno.test("whoever runs it: their home and email, not a generic one", () => {
  const rules = personal("/Users/alice", "alice@mail.test");
  assertEquals(lines("/Users/alice/dev\n/Users/alicex\nalice", rules), [1]);
  assertEquals(lines("by Alice@mail.test", rules), [1]);
  assertEquals(personal("/root", "dev@example.com"), []);
  assertEquals(personal(undefined, ""), []);
});

Deno.test("a commit is refused for its files and its message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const git = async (...args: string[]) => {
      const run = await new Deno.Command("git", {
        args,
        cwd: dir,
        env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      }).output();
      const err = new TextDecoder().decode(run.stderr);
      if (!run.success) throw new Error(err);
    };
    await git("init", "-q");
    await git("config", "user.name", "dev");
    await git("config", "user.email", "dev@example.com");
    await git("config", "core.hooksPath", "scripts/hooks");
    await Deno.mkdir(dir + "/scripts/hooks", { recursive: true });
    for (
      const f of ["check_private.ts", "hooks/pre-commit", "hooks/commit-msg"]
    ) {
      await Deno.copyFile(
        new URL(f, import.meta.url),
        dir + "/scripts/" + f,
      );
    }
    await Deno.writeTextFile(dir + "/.git/info/private-names", "acme-core\n");
    const put = async (text: string) => {
      await Deno.writeTextFile(dir + "/a.txt", text);
      await git("add", "a.txt");
    };
    await put("one\nhost: acme-core\n");
    await assertRejects(
      () => git("commit", "-qm", "add"),
      Error,
      "a.txt:2: a private name (acme-core)",
    );
    // What is staged counts, not what is on disk.
    await Deno.writeTextFile(dir + "/a.txt", "clean\n");
    await assertRejects(() => git("commit", "-qm", "add"), Error, "a.txt:2");
    await put("clean\n");
    await assertRejects(
      () => git("commit", "-qm", "for acme-core"),
      Error,
      "commit message:1",
    );
    await git("commit", "-qm", "add");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
