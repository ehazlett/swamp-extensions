// Unit tests of @ehazlett/swamp/federation with a fake `swamp` runner: the
// paths a real Hub does not take on demand (a vault that refuses the write,
// output that is not swamp's) and the exact commands run. hub_test.ts runs
// the package against a real Hub serve.
import assert from "node:assert/strict";
import {
  type Context,
  digest,
  forgetMember,
  forgetToken,
  getMember,
  listMembers,
  mintToken,
  model,
  removeMember,
  revokeToken,
} from "./federation.ts";
import { hubSettings, type Runner } from "./hub_cli.ts";

const TOKEN = "m1.Zx9yF3k2LmQ8pR7sT1uV4wX6aB0cD5eG-secret";
const created = "2026-12-18T04:19:51.758Z";
const expires = "2026-12-18T05:19:51.758Z";
const unused = {
  memberName: "m1",
  state: "unused",
  createdAt: created,
  expiresAt: expires,
};

const encode = (value: unknown) =>
  new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value),
  );

interface Call {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

/** A fake swamp: answers by the command after `serve member`. */
function fake(
  answers: Record<
    string,
    { code?: number; stdout?: unknown; stderr?: unknown }
  >,
) {
  const calls: Call[] = [];
  const runner: Runner = (argv, options) => {
    calls.push({ argv, env: options.env, cwd: options.cwd });
    const at = argv.indexOf("member");
    const command = argv.slice(at + 1).filter((a) => !a.startsWith("-"))
      .slice(0, 2).join(" ");
    const answer = answers[command] ?? answers[command.split(" ")[0]];
    if (!answer) throw new Error("unexpected command " + argv.join(" "));
    return Promise.resolve({
      code: answer.code ?? 0,
      stdout: encode(answer.stdout ?? ""),
      stderr: encode(answer.stderr ?? ""),
    });
  };
  return { runner, calls };
}

function context(globalArgs: unknown = { server: "http://127.0.0.1:9" }) {
  const written: { spec: string; name: string; data: unknown }[] = [];
  const logged: string[] = [];
  const store = new Map<string, string>();
  const ctx: Context & {
    written: typeof written;
    logged: string[];
    store: Map<string, string>;
    failPut: boolean;
  } = {
    repoDir: "/srv/hub",
    globalArgs,
    written,
    logged,
    store,
    failPut: false,
    vaultService: {
      getVaultNames: () => ["joins"],
      get(vault, key) {
        const v = store.get(vault + "/" + key);
        return v === undefined
          ? Promise.reject(new Error("missing"))
          : Promise.resolve(v);
      },
      put(vault, key, value) {
        if (ctx.failPut) return Promise.reject(new Error("refused " + value));
        store.set(vault + "/" + key, value);
        return Promise.resolve();
      },
      delete(vault, key) {
        store.delete(vault + "/" + key);
        return Promise.resolve();
      },
      supportsDelete: () => true,
    },
    logger: {
      info(message: string, ...args: unknown[]) {
        logged.push(message + JSON.stringify(args));
      },
    },
    writeResource(spec, name, data) {
      written.push({ spec, name, data });
      return Promise.resolve({ spec, name });
    },
    readResource(name) {
      const found = written.filter((w) => w.spec === "token" && w.name === name)
        .at(-1);
      return Promise.resolve(
        (found?.data as Record<string, unknown> | undefined) ?? null,
      );
    },
  };
  return ctx;
}

/** Nothing the method left or said holds the token. */
function clean(ctx: ReturnType<typeof context>, ...more: unknown[]) {
  const seen = JSON.stringify([ctx.written, ctx.logged, more]);
  assert(!seen.includes(TOKEN), "the token leaked");
  assert(!seen.includes(TOKEN.slice(3)), "the token's secret part leaked");
}

const mintArgs = {
  member: "m1",
  duration: "10m",
  vault: "joins",
  key: "join-m1",
};

Deno.test("mintToken puts the token in the vault and records only its digest", async () => {
  const ctx = context();
  const { runner, calls } = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
  });
  const result = await mintToken(mintArgs, ctx, runner);
  assert.equal(result.dataHandles.length, 1);
  assert.equal(ctx.store.get("joins/join-m1"), TOKEN);
  assert.deepEqual(ctx.written[0], {
    spec: "token",
    name: "token-m1",
    data: {
      ...unused,
      usedAt: null,
      revokedAt: null,
      memberId: null,
      vault: { vault: "joins", key: "join-m1" },
      sha256: await digest(TOKEN),
      vaultKeyDeleted: false,
    },
  });
  assert.deepEqual(calls[0].argv, [
    "swamp",
    "serve",
    "member",
    "token",
    "create",
    "m1",
    "--duration",
    "10m",
    "--server",
    "http://127.0.0.1:9",
    "--json",
  ]);
  clean(ctx, result);
});

Deno.test("a mint whose vault write fails revokes the token and says nothing of it", async () => {
  const ctx = context();
  ctx.failPut = true;
  const { runner, calls } = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
    "token revoke": {
      stdout: {
        token: { ...unused, state: "revoked", revokedAt: expires },
      },
    },
  });
  const error = await mintToken(mintArgs, ctx, runner).catch((e) => e);
  assert.match(String(error), /cannot write the join token for m1.*revoked/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].argv.slice(3, 6), ["token", "revoke", "m1"]);
  assert.equal(ctx.written.length, 0);
  clean(ctx, String(error), error?.stack);
});

Deno.test("a mint whose revoke also fails says the token is not revoked", async () => {
  const ctx = context();
  ctx.failPut = true;
  const { runner } = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
    "token revoke": { code: 1, stdout: { error: "x", code: "unavailable" } },
  });
  const error = await mintToken(mintArgs, ctx, runner).catch((e) => e);
  assert.match(String(error), /not revoked/);
  clean(ctx, String(error));
});

Deno.test("a failed token create reports its code and never its output", async () => {
  const ctx = context();
  const { runner } = fake({
    "token create": {
      code: 1,
      stderr: "     Remote   http://127.0.0.1:9\n" +
        JSON.stringify({ error: "detail " + TOKEN, code: "hub_name" }),
    },
  });
  const error = await mintToken(mintArgs, ctx, runner).catch((e) => e);
  assert.equal(String(error), "Error: swamp serve member: hub_name");
  clean(ctx, String(error));
});

Deno.test("output that is not swamp's is refused without being echoed", async () => {
  for (
    const stdout of [
      "not json " + TOKEN,
      { joinToken: TOKEN },
      { token: { ...unused, memberName: "other" }, joinToken: TOKEN },
      { token: unused, joinToken: "short" },
    ]
  ) {
    const ctx = context();
    const { runner } = fake({ "token create": { stdout } });
    const error = await mintToken(mintArgs, ctx, runner).catch((e) => e);
    assert.match(String(error), /unreadable-output|unexpected-output/);
    assert.equal(ctx.store.size, 0);
    clean(ctx, String(error));
  }
});

Deno.test("a mint into a vault the Hub lacks runs nothing", async () => {
  const ctx = context();
  const { runner, calls } = fake({});
  const error = await mintToken({ ...mintArgs, vault: "other" }, ctx, runner)
    .catch((e) => e);
  assert.match(String(error), /no vault named other/);
  assert.equal(calls.length, 0);
});

Deno.test("refused arguments are named, never echoed, and run nothing", async () => {
  const { runner, calls } = fake({});
  for (
    const input of [
      { ...mintArgs, member: "-x" },
      { ...mintArgs, member: "a.b" },
      { ...mintArgs, member: "x".repeat(65) },
      { ...mintArgs, duration: "31d" },
      { ...mintArgs, duration: "90s" },
      { ...mintArgs, duration: TOKEN },
      { ...mintArgs, key: "../k" },
    ]
  ) {
    const error = await mintToken(input, context(), runner).catch((e) => e);
    assert.match(String(error), /invalid arguments: \w+/);
    assert(!String(error).includes(TOKEN));
  }
  assert.equal(calls.length, 0);
});

Deno.test("commands run without inherited serve settings", async () => {
  Deno.env.set("SWAMP_SERVE_URL", "http://elsewhere:1");
  Deno.env.set("SWAMP_SERVER_TOKEN", "x.y");
  try {
    const ctx = context({});
    const { runner, calls } = fake({
      list: { stdout: { members: [], now: created } },
    });
    await listMembers({}, ctx, runner);
    assert.equal(calls[0].env.SWAMP_SERVE_URL, undefined);
    assert.equal(calls[0].env.SWAMP_SERVER_TOKEN, undefined);
    // Without a server, the Hub's repository directly.
    assert.deepEqual(calls[0].argv.slice(1), [
      "serve",
      "member",
      "list",
      "--repo-dir",
      "/srv/hub",
      "--json",
    ]);
  } finally {
    Deno.env.delete("SWAMP_SERVE_URL");
    Deno.env.delete("SWAMP_SERVER_TOKEN");
  }
});

Deno.test("settings: token file and CA only with a server, config only without", () => {
  const ok = (v: unknown) => hubSettings.safeParse(v).success;
  assert(ok({}));
  assert(ok({ config: "/srv/hub/.swamp/serve.yaml" }));
  assert(ok({
    server: "https://127.0.0.1:9443",
    tokenFile: "/srv/hub/admin",
    caCert: "/srv/hub/ca.pem",
  }));
  assert(!ok({ tokenFile: "/srv/hub/admin" }));
  assert(!ok({ server: "https://127.0.0.1:9443", config: "/x" }));
  assert(!ok({ server: "https://u:p@127.0.0.1:9443" }));
  assert(!ok({ server: "https://127.0.0.1:9443/path" }));
  assert(!ok({ server: "file:///etc/passwd" }));
  assert(!ok({ tokenFile: "relative" }));
  assert(!ok({ extra: 1 }));
});

Deno.test("revokeToken deletes the vault key only while it holds the minted token", async () => {
  const revokedOut = {
    token: { ...unused, state: "revoked", revokedAt: expires },
  };
  // Held as minted: deleted.
  let ctx = context();
  let f = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
    "token revoke": { stdout: revokedOut },
  });
  await mintToken(mintArgs, ctx, f.runner);
  await revokeToken({ member: "m1" }, ctx, f.runner);
  assert.equal(ctx.store.has("joins/join-m1"), false);
  assert.equal(
    (ctx.written.at(-1)!.data as { vaultKeyDeleted: boolean }).vaultKeyDeleted,
    true,
  );
  clean(ctx);
  // Rewritten since: kept.
  ctx = context();
  f = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
    "token revoke": { stdout: revokedOut },
  });
  await mintToken(mintArgs, ctx, f.runner);
  ctx.store.set("joins/join-m1", "an operator's own value");
  await revokeToken({ member: "m1" }, ctx, f.runner);
  assert.equal(ctx.store.get("joins/join-m1"), "an operator's own value");
  // Asked to keep it: kept.
  ctx = context();
  await mintToken(mintArgs, ctx, f.runner);
  await revokeToken({ member: "m1", keepVaultKey: true }, ctx, f.runner);
  assert.equal(ctx.store.get("joins/join-m1"), TOKEN);
  // A token minted elsewhere (another createdAt): the record's key is kept.
  ctx = context();
  await mintToken(mintArgs, ctx, f.runner);
  const g = fake({
    "token revoke": {
      stdout: {
        token: {
          ...revokedOut.token,
          createdAt: "2026-12-18T04:30:00.000Z",
        },
      },
    },
  });
  await revokeToken({ member: "m1" }, ctx, g.runner);
  assert.equal(ctx.store.get("joins/join-m1"), TOKEN);
  const last = ctx.written.at(-1)!.data as Record<string, unknown>;
  assert.equal(last.vault, null);
  assert.equal(last.sha256, null);
});

const memberOut = {
  memberId: "d9de675e-d01a-40ea-ba83-5d2935392cbe",
  name: "m1",
  role: "member",
  status: "online",
  joinedAt: created,
  fingerprint: { swampVersion: "v", federationRole: "member" },
  instances: [{ instanceId: "i", swampVersion: "v", firstSeen: created }],
  live: {
    lastSeenAt: expires,
    instances: [{
      instanceId: "i",
      lastSeenAt: expires,
      runtime: { team: { role: "leader" }, startedAt: created, ready: true },
    }],
  },
};

Deno.test("getMember records status, and null for a member the Hub lacks", async () => {
  let ctx = context();
  let f = fake({ get: { stdout: { member: memberOut, now: expires } } });
  await getMember({ member: "m1" }, ctx, f.runner);
  const r = ctx.written[0].data as {
    member: Record<string, unknown>;
    observedAt: string;
  };
  // The reading is the Hub's own time.
  assert.equal(r.observedAt, expires);
  assert.deepEqual(r.member, {
    memberId: memberOut.memberId,
    name: "m1",
    role: "member",
    status: "online",
    joinedAt: created,
    removedAt: null,
    lastSeenAt: expires,
    fingerprint: memberOut.fingerprint,
    instances: [{
      instanceId: "i",
      lastSeenAt: expires,
      startedAt: created,
      ready: true,
    }],
  });
  ctx = context();
  f = fake({
    get: {
      code: 1,
      stderr: "banner\n" +
        JSON.stringify({ error: "No member named 'm1'", code: "not_found" }),
    },
  });
  await getMember({ member: "m1" }, ctx, f.runner);
  assert.equal((ctx.written[0].data as { member: null }).member, null);
  // A serve that cannot be reached at all is unavailable.
  f = fake({
    get: {
      code: 1,
      stderr: "banner\n" +
        JSON.stringify({ error: "Could not connect to wss://hub:1/: x" }),
    },
  });
  await assert.rejects(
    getMember({ member: "m1" }, context(), f.runner),
    /swamp serve member: unavailable/,
  );
  // Any other failure is a failure.
  f = fake({ get: { code: 1, stdout: { error: "x", code: "unavailable" } } });
  await assert.rejects(
    getMember({ member: "m1" }, context(), f.runner),
    /unavailable/,
  );
});

Deno.test("removeMember records the removed member and refuses the Hub itself", async () => {
  const ctx = context();
  const removed = {
    ...memberOut,
    status: "removed",
    removedAt: expires,
    live: undefined,
  };
  let f = fake({ remove: { stdout: { member: removed } } });
  await removeMember({ member: "m1" }, ctx, f.runner);
  const r = ctx.written[0].data as { member: Record<string, unknown> };
  assert.equal(r.member.status, "removed");
  assert.equal(r.member.removedAt, expires);
  f = fake({
    remove: { stdout: { member: { ...removed, name: "hub", role: "hub" } } },
  });
  await assert.rejects(
    removeMember({ member: "hub" }, context(), f.runner),
    /unexpected-output/,
  );
});

Deno.test("forgetMember deletes a removed member's own record, and no other", async () => {
  const id = "5f0c2b0e-3b1f-4f0a-9d59-5f8f5a3c2d11";
  const removed = {
    ...memberOut,
    status: "removed",
    removedAt: expires,
    live: undefined,
  };
  const run = async (
    member: unknown,
    type = "swamp/serve-member",
    get: { code?: number; stdout?: unknown } = { stdout: { member } },
  ) => {
    const ctx = context();
    const argvs: string[][] = [];
    const runner: Runner = (argv) => {
      argvs.push(argv);
      const a = argv[1] === "serve"
        ? get
        : argv[2] === "get"
        ? { stdout: { id, name: "m1", type } }
        : { stdout: { deleted: { id, name: "m1", type }, dataDeleted: true } };
      return Promise.resolve({
        code: a.code ?? 0,
        stdout: encode(a.stdout ?? ""),
        stderr: encode(""),
      });
    };
    const error = await forgetMember({ member: "m1" }, ctx, runner).then(
      () => null,
      (e: Error) => e.message,
    );
    const deletes = argvs.filter((a) => a.includes("delete"));
    return { error, deletes, written: ctx.written };
  };
  const done = await run(removed);
  assert.equal(done.error, null);
  assert.deepEqual(done.deletes.map((a) => a.slice(1, 5)), [
    ["behavior", "delete", id, "--force"],
  ]);
  assert.equal((done.written[0].data as { member: unknown }).member, null);
  // Online, the Hub itself, or another behavior of the name: nothing goes.
  for (
    const [member, type, why] of [
      [memberOut, undefined, /member_not_removed/],
      [{ ...removed, role: "hub" }, undefined, /unexpected-output/],
      [removed, "@ehazlett/swamp/cluster", /unexpected-output/],
    ] as const
  ) {
    const r = await run(member, type);
    assert.match(r.error ?? "", why);
    assert.deepEqual([r.deletes, r.written], [[], []]);
  }
  // Gone already: said so, and no failure.
  const gone = await run(null, undefined, {
    code: 1,
    stdout: { error: "no member", code: "not_found" },
  });
  assert.deepEqual([gone.error, gone.deletes], [null, []]);
  assert.equal(gone.written.length, 1);
});

Deno.test("the behavior's methods and resources", () => {
  assert.equal(model.type, "@ehazlett/swamp/federation");
  assert.deepEqual(Object.keys(model.methods), [
    "mintToken",
    "listTokens",
    "revokeToken",
    "forgetToken",
    "removeMember",
    "forgetMember",
    "getMember",
    "listMembers",
  ]);
  assert.deepEqual(Object.keys(model.resources), [
    "token",
    "tokens",
    "member",
    "members",
  ]);
  // No record can hold a join token: none has a field for one.
  const shapes = JSON.stringify(
    Object.values(model.resources).map((r) => r.schema.toJSONSchema()),
  );
  assert(!/joinToken/.test(shapes));
});

Deno.test("forgetToken deletes the vault key of a used token, and only then", async () => {
  const ctx = context();
  const mint = fake({
    "token create": { stdout: { token: unused, joinToken: TOKEN } },
  });
  await mintToken(mintArgs, ctx, mint.runner);
  // Still unused: refused, and the key stays.
  let f = fake({ "token list": { stdout: { tokens: [unused] } } });
  await assert.rejects(
    forgetToken({ member: "m1" }, ctx, f.runner),
    /token_unused/,
  );
  assert.equal(ctx.store.get("joins/join-m1"), TOKEN);
  // Used by the join: the key goes, the record says so.
  const used = { ...unused, state: "used", usedAt: expires, memberId: "x" };
  f = fake({ "token list": { stdout: { tokens: [used] } } });
  await forgetToken({ member: "m1" }, ctx, f.runner);
  assert.equal(ctx.store.has("joins/join-m1"), false);
  const record = ctx.written.at(-1)!.data as Record<string, unknown>;
  assert.equal(record.state, "used");
  assert.equal(record.vaultKeyDeleted, true);
  assert.equal(record.sha256, await digest(TOKEN));
  // Again: nothing left to delete, still recorded as deleted.
  await forgetToken({ member: "m1" }, ctx, f.runner);
  assert.equal(
    (ctx.written.at(-1)!.data as { vaultKeyDeleted: boolean })
      .vaultKeyDeleted,
    true,
  );
  // A key rewritten since is not the minted token: left alone.
  const other = context();
  await mintToken(mintArgs, other, mint.runner);
  other.store.set("joins/join-m1", "something else entirely");
  await forgetToken({ member: "m1" }, other, f.runner);
  assert.equal(other.store.get("joins/join-m1"), "something else entirely");
  // Nothing minted here: refused.
  await assert.rejects(
    forgetToken({ member: "m2" }, context(), f.runner),
    /no token minted here/,
  );
  clean(ctx);
});
