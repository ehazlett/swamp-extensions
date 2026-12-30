// club-key.sh against a swamp that only writes down what it was asked.
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";

const script = new URL("club-key.sh", import.meta.url).pathname;
const KEY = "swamp_org_0123abcd";
const TOKEN = "sign.in-token_1";

const swamp = `#!/bin/sh
[ -z "$SWAMP_API_KEY$SWAMP_API_KEY_FILE$SWAMP_SIGNIN_TOKEN" ] || exit 9
echo "$*" >> "$RIG/calls"
case "$*" in
"auth whoami --json")
  [ ! -f "$RIG/signed-out" ] || exit 1
  printf '{\\n  "username": "alice",\\n  "collectives": [\\n'
  sed '$!s/$/,/' "$RIG/collectives"
  printf '  ],\\n  "collectiveEntitlements": [\\n    {\\n      "slug": "other"\\n    }\\n  ]\\n}\\n' ;;
"vault list-keys "*) [ ! -f "$RIG/no-vault" ] ;;
"auth token create "*)
  [ ! -f "$RIG/half" ] || { printf '{\\n  "key": "${KEY}"\\n}\\n'; exit; }
  printf '{\\n  "key": "${KEY}",\\n  "signinToken": "${TOKEN}"\\n}\\n' ;;
"vault put "*)
  [ ! -f "$RIG/no-$4" ] || { cat >/dev/null; exit 1; }
  cat > "$RIG/stored-$4" ;;
*) exit 8 ;;
esac
`;

async function run(
  args: string[],
  { collectives = ["example-team"], flags = [] as string[] } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "club-key-" });
  try {
    await Deno.mkdir(dir + "/bin");
    await Deno.writeTextFile(dir + "/bin/swamp", swamp, { mode: 0o755 });
    await Deno.writeTextFile(dir + "/bin/sleep", "#!/bin/sh\n", {
      mode: 0o755,
    });
    await Deno.writeTextFile(
      dir + "/collectives",
      collectives.map((c) => `    "${c}"\n`).join(""),
    );
    for (const f of flags) await Deno.writeTextFile(dir + "/" + f, "");
    const out = await new Deno.Command("/bin/sh", {
      args: [script, ...args],
      clearEnv: true,
      env: {
        PATH: dir + "/bin:/usr/bin:/bin",
        RIG: dir,
        SWAMP_API_KEY: "someone-else",
      },
      stdin: "null",
    }).output();
    const read = (name: string) =>
      Deno.readTextFile(dir + "/" + name).catch(() => "");
    const text = new TextDecoder();
    return {
      ok: out.success,
      said: text.decode(out.stdout) + text.decode(out.stderr),
      calls: (await read("calls")).trim().split("\n"),
      club: await read("stored-member-club"),
      signin: await read("stored-member-signin"),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const HUB = ["--server", "wss://hub.example.com"];
const made = (calls: string[]) =>
  calls.filter((c) => c.startsWith("auth token create "));

Deno.test("club-key: a key with both scopes, on the Hub and nowhere else", async () => {
  const r = await run([...HUB, "--yes"]);
  assert(r.ok, r.said);
  assertEquals([r.club, r.signin], [KEY, TOKEN]);
  assert(
    /--collective example-team --scopes serve:\*,oauth:manage --name aster-clusters-[0-9-]+ --json$/
      .test(made(r.calls)[0]),
  );
  assertEquals(r.calls.slice(-2), [
    "vault put aster member-club --yes --server wss://hub.example.com",
    "vault put aster member-signin --yes --server wss://hub.example.com",
  ]);
  for (const secret of [KEY, TOKEN]) {
    assert(!r.said.includes(secret));
    assert(!r.calls.join("\n").includes(secret));
  }
});

Deno.test("club-key: makes no key when it could not be stored or was not agreed to", async () => {
  for (
    const [args, options, why] of [
      [[...HUB], {}, "nobody to ask"],
      [["--yes"], { flags: ["signed-out"] }, "sign in first"],
      [["--yes"], { flags: ["no-vault"] }, "vault aster"],
      [["--yes"], { collectives: ["a", "b"] }, "--collective: a b"],
      [["--yes"], { collectives: [] }, "in no collective"],
      [["--nonsense"], {}, "unknown option"],
    ] as const
  ) {
    const r = await run(
      [...args],
      {
        collectives: ["example-team"],
        flags: [],
        ...options,
      } as Parameters<typeof run>[1],
    );
    assert(!r.ok && r.said.includes(why), why + ": " + r.said);
    assertEquals(made(r.calls), []);
  }
});

Deno.test("club-key: says what is left when it stopped half way", async () => {
  for (
    const [flag, why] of [
      ["half", "revoke aster-clusters-"],
      ["no-member-club", "revoke aster-clusters-"],
      ["no-member-signin", "run this again"],
    ]
  ) {
    const r = await run(["--yes"], { flags: [flag] });
    assert(!r.ok && r.said.includes(why), r.said);
    assert(!r.said.includes(KEY) && !r.said.includes(TOKEN));
    assertEquals(r.signin, "");
  }
});
