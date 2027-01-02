import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  assertVaultExistenceExportConformance,
  assertVaultExportConformance,
  withMockedCommand,
} from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import { vault } from "./mod.ts";

const LISTING = JSON.stringify([
  // An SSH key, another set, and another space, none of them this vault's.
  { kind: "ssh", name: "deploy", space: "global", variables: [] },
  { kind: "env", name: "prod", space: "global", variables: ["PROD_ONLY"] },
  { kind: "env", name: "default", space: "other", variables: ["ELSEWHERE"] },
  {
    kind: "env",
    name: "default",
    space: "global",
    always: false,
    variables: ["TOKEN", "API_KEY"],
  },
]);

const provider = (config: Record<string, unknown> = {}) =>
  vault.createProvider("w", config);

Deno.test("export conforms", () => {
  const configs = {
    validConfigs: [{}, { space: "work", set: "prod", command: "/x/ward" }],
    invalidConfigs: [{ space: "" }, { set: "--always" }, { token: "x" }],
  };
  assertVaultExportConformance(vault, configs);
  assertVaultExistenceExportConformance(vault, {
    validConfigs: configs.validConfigs,
  });
});

Deno.test("get returns the value exactly, whitespace and newlines included", async () => {
  const value = " line one\nline two\n";
  const { result, calls } = await withMockedCommand(
    () => ({ stdout: value, code: 0 }),
    () => provider().get("TOKEN"),
  );
  assertEquals(result, value);
  assertEquals(calls.map((c) => [c.command, ...c.args]), [
    ["ward", "get", "TOKEN", "--use-unlock", "--global", "--set", "default"],
  ]);
});

Deno.test("what follows # says what it is for, and is no part of the name", async () => {
  const { calls } = await withMockedCommand(
    () => ({ stdout: "v", code: 0 }),
    async () => {
      await provider().get("TOKEN#Nightly build");
      await provider().get("TOKEN#--global");
      await provider().get("TOKEN# ");
      await assertRejects(() => provider().get("#Nightly build"));
      await assertRejects(() => provider().get("--json#Nightly build"));
    },
  );
  const get = ["get", "TOKEN", "--use-unlock", "--global", "--set", "default"];
  assertEquals(calls.map((c) => c.args), [
    [...get, "--as", "Nightly build"],
    [...get, "--as", "--global"],
    get,
  ]);
  const { result } = await withMockedCommand(
    () => ({ stdout: LISTING, code: 0 }),
    () => provider().has("TOKEN#Nightly build"),
  );
  assertEquals(result, true);
});

Deno.test("several names are one request, and come back as JSON", async () => {
  const { result, calls } = await withMockedCommand(
    // In another order, and with one nobody asked for.
    () => ({
      stdout: JSON.stringify({ EXTRA: "x", KEY: 'a\n"b"', KEY_ID: "7" }),
      code: 0,
    }),
    () => provider().get("KEY_ID, KEY#Nightly build"),
  );
  assertEquals(result, JSON.stringify({ KEY_ID: "7", KEY: 'a\n"b"' }));
  assertEquals(calls.map((c) => c.args), [[
    ...["get", "KEY_ID", "KEY", "--use-unlock", "--global", "--set", "default"],
    ...["--json", "--as", "Nightly build"],
  ]]);
});

Deno.test("several names fail together, without saying a value", async () => {
  for (
    const stdout of ["LEAK", "[]", '{"ONE":"LEAK"}', '{"ONE":"LEAK","TWO":1}']
  ) {
    await withMockedCommand(() => ({ stdout, code: 0 }), async () => {
      const error = await assertRejects(
        () => provider().get("ONE,TWO"),
        Error,
        "did not return",
      );
      assertEquals(error.message.includes("LEAK"), false);
    });
  }
  const { calls } = await withMockedCommand(
    () => ({ stdout: "{}", code: 0 }),
    async () => {
      for (const key of ["ONE,", ",ONE", "ONE,--global", ","]) {
        const error = await assertRejects(() => provider().get(key), Error);
        assertEquals(
          (error as Error & { code?: string }).code,
          "secret_not_found",
        );
      }
    },
  );
  assertEquals(calls.length, 0);
});

Deno.test("has wants every one of several names", async () => {
  await withMockedCommand(() => ({ stdout: LISTING, code: 0 }), async () => {
    assertEquals(await provider().has("TOKEN,API_KEY#Nightly build"), true);
    assertEquals(await provider().has("TOKEN,NOPE"), false);
  });
});

Deno.test("get keeps a BOM and refuses bytes it cannot return exactly", async () => {
  const dir = await Deno.makeTempDir();
  const command = `${dir}/ward`;
  try {
    await Deno.writeTextFile(
      command,
      `#!/bin/sh
case "$2" in
  BOM) printf '\\357\\273\\277v' ;;
  *) printf 'LEAK\\377' ;;
esac
`,
    );
    await Deno.chmod(command, 0o755);
    assertEquals(await provider({ command }).get("BOM"), "\uFEFFv");
    const error = await assertRejects(
      () => provider({ command }).get("BINARY"),
      Error,
      "not UTF-8",
    );
    assertEquals(error.message.includes("LEAK"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("space, set and command come from the config", async () => {
  const { calls } = await withMockedCommand(
    () => ({ stdout: "v", code: 0 }),
    () =>
      provider({ space: "work", set: "prod", command: "/x/ward" }).get("TOKEN"),
  );
  assertEquals(calls[0].command, "/x/ward");
  assertEquals(calls[0].args.slice(3), ["--space", "work", "--set", "prod"]);
});

Deno.test("only exit 3 is a missing secret", async () => {
  for (const code of [1, 3, 4, 5, 6, 7]) {
    await withMockedCommand(
      () => ({ stdout: "LEAK", stderr: "ward: why", code }),
      async () => {
        const error = await assertRejects(
          () => provider().get("TOKEN"),
          Error,
        ) as Error & { code?: string };
        assertEquals(
          error.code,
          code === 3 ? "secret_not_found" : undefined,
          `exit ${code}`,
        );
        assertEquals(error.message.includes("LEAK"), false);
      },
    );
  }
});

Deno.test("a key that looks like a flag never reaches ward", async () => {
  const { calls } = await withMockedCommand(
    () => ({ stdout: "every variable", code: 0 }),
    async () => {
      for (const key of ["", "--json"]) {
        const error = await assertRejects(() => provider().get(key), Error);
        assertEquals(
          (error as Error & { code?: string }).code,
          "secret_not_found",
        );
      }
    },
  );
  assertEquals(calls.length, 0);
});

Deno.test("list and has see only this set's variables, and never read one", async () => {
  const { calls } = await withMockedCommand(
    () => ({ stdout: LISTING, code: 0 }),
    async () => {
      const p = provider();
      assertEquals(await p.list(), ["API_KEY", "TOKEN"]);
      assertEquals(await p.has("TOKEN"), true);
      for (const key of ["deploy", "PROD_ONLY", "ELSEWHERE", "NOPE"]) {
        assertEquals(await p.has(key), false, key);
      }
    },
  );
  assertEquals(calls.every((c) => c.args[0] === "ls"), true);
});

Deno.test("has fails, rather than answering no, when ward cannot say", async () => {
  await withMockedCommand(
    () => ({ stdout: "", stderr: "ward: not running", code: 7 }),
    () => assertRejects(() => provider().has("TOKEN"), Error, "not running"),
  );
  await withMockedCommand(
    () => ({ stdout: "{}", code: 0 }),
    () => assertRejects(() => provider().has("TOKEN"), Error, "understand"),
  );
});

Deno.test("put refuses without running ward or repeating the value", async () => {
  const { calls } = await withMockedCommand(
    () => ({ stdout: "", code: 0 }),
    async () => {
      const error = await assertRejects(
        () => provider().put("TOKEN", "hunter2"),
        Error,
        "ward set TOKEN --global --set default",
      );
      assertEquals(error.message.includes("hunter2"), false);
      await assertRejects(
        () => provider().put("ONE,TWO#Nightly build", "x"),
        Error,
        "ward set ONE TWO --global",
      );
    },
  );
  assertEquals(calls.length, 0);
});

Deno.test("a missing ward says how to fix it", async () => {
  await assertRejects(
    () => provider({ command: "/nonexistent/ward" }).get("TOKEN"),
    Error,
    "Install Ward",
  );
});

Deno.test("parallel reads all reach ward together, so one approval can cover them", async () => {
  // A real script: each copy waits until the other has started too.
  const dir = await Deno.makeTempDir();
  const command = `${dir}/ward`;
  try {
    await Deno.writeTextFile(
      command,
      `#!/bin/sh
: > "${dir}/$2"
i=0
while [ ! -e "${dir}/ONE" ] || [ ! -e "${dir}/TWO" ]; do
  i=$((i + 1))
  [ $i -gt 100 ] && exit 5
  sleep 0.1
done
printf %s "$2"
`,
    );
    await Deno.chmod(command, 0o755);
    const [a, b] = [provider({ command }), provider({ command })];
    assertEquals(await Promise.all([a.get("ONE"), b.get("TWO")]), [
      "ONE",
      "TWO",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
