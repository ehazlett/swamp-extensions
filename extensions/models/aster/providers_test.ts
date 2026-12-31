// Connecting a provider with the swamp CLI, the vault and runModel replaced by
// ones that keep what they get. check_providers.ts does it through swamp.
import assert from "node:assert/strict";
import type { SetupChecked } from "../provider/contract/setup.ts";
import { form, settings } from "../provider/nox/setup.ts";
import {
  check,
  checkArgs,
  connect as connectRun,
  connectArgs,
  type Context,
  look,
  model,
  replaceArgs,
  replaceCredential,
} from "./providers.ts";
import { guideOf, secretKey } from "./provider_guide.ts";
import { io } from "./setup.ts";

const TYPE = "@ehazlett/aster/provider/nox";
const SECRET = "nox-secret-value-0001";
const answers = {
  url: "https://nox.example.com",
  project: "clusters",
  network: "lab",
  worker: "node-1",
  image: "debian-13",
};
const fine: SetupChecked = { ok: true, problems: [], choices: {}, notes: [] };

let current: { written: Set<string> };
/** A swamp of maps: its behaviors, vault and records, and all it was told. */
async function world(options: { installed?: boolean } = {}) {
  const stateRoot = await Deno.makeTempDir() + "/providers";
  const behaviors = new Map<string, string>();
  const vault = new Map<string, string>();
  const records = new Map<string, Record<string, unknown>>();
  const calls: { type: string; method: string; arguments: unknown }[] = [];
  const cli: string[][] = [];
  const w = {
    stateRoot,
    behaviors,
    vault,
    records,
    calls,
    cli,
    log: [] as string[],
    written: new Set<string>(),
    /** What the provider says, given the token it would read. */
    says: (_token?: string): SetupChecked => fine,
    capabilities: true,
    context: null as unknown as Context,
  };
  current = w;
  const put = (behavior: string, spec: string, name: string, data: unknown) =>
    records.set(
      [behavior, spec, name].join("|"),
      structuredClone(data) as Record<string, unknown>,
    );
  io.runner = (args) => {
    cli.push(args);
    const [, verb, , fleet] = args;
    let out: unknown = {};
    if (args.includes("search")) {
      out = {
        results: [
          "@swamp/ssh",
          ...options.installed === false ? [] : [TYPE, TYPE + "/setup"],
        ]
          .map((normalized) => ({ normalized })),
      };
    } else if (args.includes("describe")) {
      out = {
        methods: ["setupForm", "setupCheck", "setupSettings"].map((name) => ({
          name,
        })),
      };
    } else if (verb === "list") {
      out = { results: [...behaviors].map(([name, type]) => ({ name, type })) };
    } else if (verb === "create") behaviors.set(fleet, args[2]);
    return Promise.resolve({
      code: 0,
      stdout: new TextEncoder().encode(JSON.stringify(out)),
    });
  };
  w.context = {
    repoDir: "/nowhere",
    globalArgs: { stateRoot, vault: "aster" },
    definition: { name: "aster-providers" },
    logger: {
      info: (m, p) => void w.log.push(m + JSON.stringify(p ?? {})),
    },
    vaultService: {
      get: (_, key) =>
        vault.has(key)
          ? Promise.resolve(vault.get(key)!)
          : Promise.reject(new Error("no such key")),
      put: (_, key, value) => Promise.resolve(void vault.set(key, value)),
      delete: (_, key) => Promise.resolve(void vault.delete(key)),
      getVaultNames: () => ["aster"],
    },
    writeResource(spec, name, data) {
      // As swamp has it: a run writes each record once.
      assert(!w.written.has(name), "Duplicate data instance name " + name);
      w.written.add(name);
      put("aster-providers", spec, name, data);
      return Promise.resolve({ name });
    },
    readModelData: (behavior, spec) =>
      Promise.resolve(
        [...records].map(([k, attributes]) => ({ k: k.split("|"), attributes }))
          .filter(({ k }) => k[0] === behavior && k[1] === spec)
          .map(({ k, attributes }) => ({ name: k[2], attributes })),
      ),
    // deno-lint-ignore no-explicit-any
    runModel({ modelType, name, method, arguments: a }: any) {
      calls.push({ type: modelType, method, arguments: a });
      behaviors.set(name, modelType);
      if (method === "setupForm") put(name, "form", "form", form);
      if (method === "setupCheck") {
        put(
          name,
          "checked",
          "checked",
          w.says(vault.get(a.secrets.token?.key)),
        );
      }
      if (method === "setupSettings") put(name, "made", "made", settings(a));
      return Promise.resolve(
        method === "capabilities" && !w.capabilities
          ? {
            ok: false as const,
            error: { message: "image unavailable\nmore" },
          }
          : { ok: true as const, resources: [] },
      );
    },
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;
const connect = (input: Parameters<typeof connectRun>[0], context: Context) => {
  current.written.clear();
  return connectRun(input, context);
};

/** Everything but the vault: nowhere in it may a secret be. */
const outside = (w: World) =>
  JSON.stringify([[...w.records], w.calls, w.cli, w.log]);
const lab = (more: Record<string, unknown> = {}) =>
  connectArgs.parse({
    type: TYPE,
    name: "lab",
    answers,
    credentials: { token: SECRET },
    ...more,
  });

Deno.test("credentials are a sensitive argument of every method that takes them", () => {
  for (const args of [checkArgs, connectArgs, replaceArgs]) {
    assert.equal(args.shape.credentials.meta()?.sensitive, true);
  }
  assert.deepEqual(Object.keys(model.methods), [
    "look",
    "check",
    "connect",
    "replaceCredential",
  ]);
});

Deno.test("connect stores the credential, makes the provider and says what makes its fleet", async () => {
  const w = await world();
  const { connection } = await connect(lab(), w.context);
  assert.equal(connection.status, "connected", connection.reason);
  assert.deepEqual([...w.vault], [["lab-token", SECRET]]);
  assert.deepEqual(connection.credentials, {
    token: { vault: "aster", key: "lab-token" },
  });
  assert.equal(w.behaviors.get("lab"), TYPE);
  assert(!w.cli.some((a) => a[1] === "create"));
  const stat = await Deno.stat(w.stateRoot + "/lab");
  assert.equal(stat.mode! & 0o777, 0o700);
  const fleet = async () =>
    (await look({}, w.context)).existing.map((e) => e.fleetCommand);
  assert.match(
    (await fleet())[0]!,
    /^swamp behavior create @swamp\/ssh lab-ssh .*'hosts=\$\{\{.*"lab", "sshHost"/,
  );
  w.behaviors.set("lab-ssh", "@swamp/ssh");
  assert.deepEqual(await fleet(), [null]);
  // The template's entry, with the defaults filled in and by reference.
  assert.equal(connection.entry!.credentialRef, "vault:aster/lab-token");
  assert.equal(connection.answers.maxCpus, 4);
  assert(!outside(w).includes(SECRET));
  await assert.rejects(connect(lab(), w.context), /lab is connected/);
});

Deno.test("a stored credential is used where it is, and never copied", async () => {
  const w = await world();
  w.vault.set("my-token", SECRET);
  const { connection } = await connect(
    lab({ credentials: undefined, stored: { token: "my-token" } }),
    w.context,
  );
  assert.equal(connection.status, "connected", connection.reason);
  assert.equal(connection.entry!.credentialRef, "vault:aster/my-token");
  assert.deepEqual([...w.vault.keys()], ["my-token"]);
});

Deno.test("a credential that does not work is kept nowhere, and nothing is made", async () => {
  const w = await world();
  w.says = () => ({
    ...fine,
    ok: false,
    problems: [{ field: "token", message: "Nox does not take this token" }],
  });
  const { connection } = await connect(lab(), w.context);
  assert.deepEqual([connection.status, connection.reason], [
    "failed",
    "Nox does not take this token",
  ]);
  assert.equal(w.vault.size, 0);
  assert(!w.behaviors.has("lab"));
  // The same name again, with one that does.
  w.says = () => fine;
  assert.equal(
    (await connect(lab(), w.context)).connection.status,
    "connected",
  );
});

Deno.test("a connect that stopped after storing the credential goes on", async () => {
  const w = await world();
  w.capabilities = false;
  const first = (await connect(lab(), w.context)).connection;
  assert.deepEqual([first.status, first.reason], [
    "failed",
    "image unavailable",
  ]);
  // Cut off, not failed: only the note of what it was about to write is left.
  w.records.delete("aster-providers|connection|connection-lab");
  w.capabilities = true;
  assert.equal(
    (await connect(lab(), w.context)).connection.status,
    "connected",
  );
});

Deno.test("what is someone else's is left alone", async () => {
  const w = await world();
  w.vault.set("lab-token", "theirs");
  const held = (await connect(lab(), w.context)).connection;
  assert.match(held.reason, /has a key lab-token already/);
  assert.deepEqual([...w.vault], [["lab-token", "theirs"]]);
  w.vault.clear();
  w.behaviors.set("lab", TYPE);
  await assert.rejects(connect(lab(), w.context), /the name lab is taken/);
  w.behaviors.delete("lab");
  w.behaviors.set("lab-ssh", "@acme/other");
  await assert.rejects(
    connect(lab(), w.context),
    /the name lab-ssh is taken/,
  );
  for (const name of ["aster-lab", "Lab", "../x"]) {
    assert.throws(() => lab({ name }));
  }
});

Deno.test("check keeps nothing, and a secret among the settings goes no further", async () => {
  const w = await world();
  const seen: (string | undefined)[] = [];
  w.says = (token) => (seen.push(token), fine);
  const given = checkArgs.parse({
    type: TYPE,
    answers,
    credentials: { token: SECRET },
  });
  assert.equal((await check(given, w.context)).ok, true);
  assert.deepEqual(seen, [SECRET]);
  assert.equal(w.vault.size, 0);
  assert(!outside(w).includes(SECRET));
  const wrong = await check(
    { ...given, answers: { ...answers, token: SECRET } },
    w.context,
  );
  assert.equal(wrong.ok, false);
  assert.equal(seen.length, 1);
  assert(!JSON.stringify([wrong, outside(w)]).includes(SECRET));
});

Deno.test("a credential is replaced only by one that works", async () => {
  const w = await world();
  await connect(lab(), w.context);
  const next = "nox-secret-value-0002";
  const input = replaceArgs.parse({
    name: "lab",
    credentials: { token: next },
  });
  w.says = (t) =>
    t === SECRET ? fine : {
      ...fine,
      ok: false,
      problems: [{ field: "token", message: "wrong" }],
    };
  await assert.rejects(
    replaceCredential(input, w.context),
    /nothing was changed: wrong/,
  );
  assert.deepEqual([...w.vault], [["lab-token", SECRET]]);
  w.says = () => fine;
  await replaceCredential(input, w.context);
  assert.deepEqual([...w.vault], [["lab-token", next]]);
  assert(!outside(w).includes(next));
});

Deno.test("look: an installed provider's own guide, else how to get one", async () => {
  const w = await world();
  const found = await look({ server: "wss://hub.example.com" }, w.context);
  assert.deepEqual(found.forms.map((f) => f.provider), [TYPE]);
  assert.deepEqual(found.existing, []);
  assert.equal(found.guides.length, 1);
  assert(found.guides[0].installed);
  const none = await look({}, (await world({ installed: false })).context);
  assert.deepEqual(none.forms, []);
  assert.deepEqual(none.guides.map((g) => [g.type, g.installed]), [
    [TYPE, false],
  ]);
  assert.deepEqual(none.guides[0].steps[0].commands, [
    "swamp extension pull " + TYPE,
    "swamp serve reload",
  ]);
  for (
    const server of ["wss://YOUR-HUB", "https://hub.example.com/w/edge-dns"]
  ) {
    const far = await look(
      { server },
      (await world({ installed: false })).context,
    );
    const install = [
      `swamp extension pull ${TYPE} --server ${server}`,
      `swamp serve reload --server ${server}`,
    ];
    assert.deepEqual(far.guides[0].steps[0].commands, install);
    for (const c of install) assert(far.guides[0].prompt.includes("  " + c));
  }
});

Deno.test("the Hub's address is an address and nothing a shell reads", () => {
  const { server } = model.methods.look.arguments.shape;
  assert(server.safeParse("https://hub.example.com:9090/w/edge").success);
  for (const bad of ["hub.example.com", "https://hub/$(id)", "https://h/;x"]) {
    assert(!server.safeParse(bad).success, bad);
  }
});

Deno.test("the guide asks for every setting and never for a secret in the chat", async () => {
  const place = {
    server: "wss://hub.example.com",
    vault: "aster",
    vaultExists: false,
  };
  const g = guideOf(form, place);
  const commands = g.steps.flatMap((s) => s.commands);
  assert(commands.every((c) => c.includes(" --server wss://hub.example.com")));
  assert(commands.some((c) => c.startsWith("swamp vault create ")));
  for (const f of form.fields.filter((f) => f.kind !== "secret")) {
    assert(g.prompt.includes("- " + f.name + ": "), f.name);
  }
  assert.match(g.prompt, /Never ask me to paste a secret/);
  // The commands parse as a shell reads them, and put the secret on stdin.
  const put = commands.find((c) => c.includes("vault put"))!;
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    dir + "/swamp",
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$OUT.args"; cat > "$OUT.in"\n',
    { mode: 0o755 },
  );
  await Deno.writeTextFile(dir + "/stty", "#!/bin/sh\n", { mode: 0o755 });
  const sh = new Deno.Command("sh", {
    args: ["-c", put],
    env: { PATH: dir + ":/usr/bin:/bin", OUT: dir + "/out" },
    stdin: "piped",
    stdout: "null",
  }).spawn();
  const writer = sh.stdin.getWriter();
  await writer.write(new TextEncoder().encode(SECRET + "\n"));
  await writer.close();
  assert((await sh.status).success);
  assert.equal(await Deno.readTextFile(dir + "/out.in"), SECRET);
  assert(!(await Deno.readTextFile(dir + "/out.args")).includes(SECRET));
  assert.equal(secretKey("lab", "apiToken"), "lab-api-token");
});
