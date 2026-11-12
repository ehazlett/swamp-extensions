import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { catFile, commandLocale, instanceName, runCommand } from "./command.ts";

Deno.test("runCommand captures output and exit code", async () => {
  const r = await runCommand(
    "sh",
    ["-c", "echo out; echo err >&2; exit 3"],
    5000,
  );
  assertEquals(r, { code: 3, stdout: "out\n", stderr: "err\n" });
});

Deno.test("runCommand passes arguments without a shell", async () => {
  const r = await runCommand("sh", [
    "-c",
    'printf "%s" "$1"',
    "sh",
    "a; echo b",
  ], 5000);
  assertEquals(r.stdout, "a; echo b");
});

Deno.test("runCommand sets the locale", async () => {
  const r = await runCommand("sh", ["-c", 'printf "%s" "$LC_ALL"'], 5000, "C");
  assertEquals(r.stdout, "C");
});

Deno.test("runCommand rejects after the timeout", async () => {
  await assertRejects(
    () => runCommand("sh", ["-c", "sleep 5"], 100),
    Error,
    "timed out after 100ms",
  );
});

Deno.test("catFile reads a file and reports a missing one", async () => {
  const path = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(path, "hello\n");
    assertEquals(await catFile(path, 5000), "hello\n");
  } finally {
    await Deno.remove(path);
  }
  await assertRejects(
    () => catFile("/nonexistent/node-inventory-test", 5000),
    Error,
    "cat /nonexistent/node-inventory-test exited",
  );
});

Deno.test("commandLocale", () => {
  assertEquals(commandLocale("linux"), "C.UTF-8");
  assertEquals(commandLocale("darwin"), "C");
});

Deno.test("instanceName", () => {
  assertEquals(instanceName("web-01.example.com."), "web-01.example.com");
  assertEquals(instanceName("web 01/a"), "web-01-a");
});

Deno.test("runCommand reports a command killed by a signal", async () => {
  await assertRejects(
    () => runCommand("sh", ["-c", "kill -TERM $$"], 5000),
    Error,
    "sh was killed by SIGTERM",
  );
});

Deno.test("runCommand clears LANGUAGE so messages stay untranslated", async () => {
  const r = await runCommand("sh", ["-c", 'printf "[%s]" "$LANGUAGE"'], 5000);
  assertEquals(r.stdout, "[]");
});

Deno.test({
  name: "a command still hung from a timeout is not started again",
  // The abandoned grandchild outlives the test by design.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // The background sleep keeps the output pipe open after sh is killed,
    // as an unkillable process would.
    const args = ["-c", "sleep 2 & sleep 2", "hung-test"];
    await assertRejects(
      () => runCommand("sh", args, 100),
      Error,
      "timed out after 100ms",
    );
    await assertRejects(
      () => runCommand("sh", args, 100),
      Error,
      "still hung; not starting another",
    );
    // A different command line is unaffected.
    assertEquals((await runCommand("sh", ["-c", "true"], 5000)).code, 0);
  },
});
