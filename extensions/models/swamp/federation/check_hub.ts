/**
 * The offline check of `@ehazlett/swamp/federation` against a real Hub.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_hub.ts
 *
 * Inside a harness sandbox (bubblewrap: no network but its own loopback, an
 * isolated HOME, no inherited serve settings) it starts a Hub serve of the
 * pinned swamp build: a scratch repo whose `serve.yaml` is version 2 with
 * `federation.role: hub`, token auth, on loopback. Every method of the
 * package runs through that serve, as an operator would run it, and its
 * commands reach the Hub's API with the Hub's own admin token file. A second
 * serve joins the Hub with the token a mint put in the vault.
 *
 * Then the secret audit reads every file both repos and both serves left,
 * every line any command printed and the serves' logs, and looks for each
 * minted join token and the admin token in every form `audit.ts` knows. It
 * also checks that a copy planted on purpose is found.
 *
 * It prints one JSON line per step and one summary line. hub_test.ts runs it.
 */
import assert from "node:assert/strict";
import { insideSandbox, sandbox } from "../../provider/contract/ssh_harness.ts";
import { Audit } from "../cluster/audit.ts";
import { release } from "../serve/state.ts";
import { digest } from "./federation.ts";

export const HUB_PORT = 18471;
export const MEMBER_PORT = 18472;
const HUB = "http://127.0.0.1:" + HUB_PORT;
const BEHAVIOR = "hub-federation";
const VAULT = "joins";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const here = (name: string) => new URL(name, import.meta.url).pathname;

export interface Step {
  step: string;
  ok: boolean;
  ms: number;
  error?: string;
}
export interface Summary {
  summary: true;
  steps: number;
  failed: number;
  interfaces: string[];
  version: string;
  /** Names of the secrets the audit looked for. */
  secrets: string[];
  /** Files the audit read. */
  files: number;
  /** Lines of command output and logs the audit read. */
  transcript: number;
  /** Whether a planted copy of a join token was found. */
  plantedFound: boolean;
  hits: string[];
}

/** Every line any command here printed, for the audit. */
const transcript: string[] = [];

async function swamp(
  cwd: string,
  args: string[],
  options: { stdin?: string; fail?: boolean; keep?: boolean } = {},
) {
  const child = new Deno.Command("swamp", {
    cwd,
    args: [...args, "--json"],
    signal: AbortSignal.timeout(180000),
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(options.stdin));
    await writer.close();
  }
  const result = await child.output();
  const out = text(result.stdout);
  const err = text(result.stderr);
  // A command that prints a secret on purpose (reading the vault) is not
  // part of what the package printed, and is left out of the transcript.
  if (options.keep !== false) transcript.push(out, err);
  if (result.success === Boolean(options.fail)) {
    throw new Error(
      "swamp " + args.slice(0, 4).join(" ") + " exited " + result.code +
        (options.keep === false ? "" : ":\n" + out.slice(-3000) +
          err.slice(-3000)),
    );
  }
  // A failure is returned as its printed text, to check why it failed.
  if (options.fail) return { failure: out + err };
  try {
    return JSON.parse(out);
  } catch {
    return { stdout: out };
  }
}

async function interfaces() {
  const out = await new Deno.Command("cat", { args: ["/proc/net/dev"] })
    .output();
  return text(out.stdout).split("\n").filter((l) => l.includes(":"))
    .map((l) => l.split(":")[0].trim());
}

async function waitReady(port: number) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch("http://127.0.0.1:" + port + "/ready");
      await r.body?.cancel();
      if (r.ok) return;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("serve on port " + port + " never became ready");
}

class Serve {
  #child: Deno.ChildProcess;
  readonly log: string;
  private constructor(child: Deno.ChildProcess, log: string) {
    this.#child = child;
    this.log = log;
  }
  static async start(dir: string, port: number, extra: string[] = []) {
    const log = dir + ".serve.log";
    const file = await Deno.open(log, { write: true, create: true });
    const child = new Deno.Command("swamp", {
      cwd: dir,
      args: [
        "serve",
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--no-schedule",
        ...extra,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    child.stdout.pipeTo(file.writable, { preventClose: true }).catch(() => {});
    child.stderr.pipeTo(file.writable).catch(() => {});
    const serve = new Serve(child, log);
    await waitReady(port);
    return serve;
  }
  async stop() {
    try {
      this.#child.kill("SIGTERM");
    } catch { /* gone */ }
    await this.#child.status;
  }
}

async function check() {
  const base = Deno.env.get("TMPDIR")!;
  const steps: Step[] = [];
  const audit = new Audit();
  const nets = await interfaces();
  assert.deepEqual(nets, ["lo"], "an interface besides loopback");
  for (const name of Object.keys(Deno.env.toObject())) {
    assert(!/^SWAMP_(SERVE|SERVER)_/.test(name), "inherited " + name);
  }
  const version = text(
    (await new Deno.Command("swamp", { args: ["--version"] }).output()).stdout,
  ).trim();
  assert.equal(version, "swamp " + release.version, "not the pinned swamp");

  const hub = base + "/hub";
  const member = base + "/member";
  const adminFile = base + "/hub-admin-token";
  const joinFile = base + "/member-join-token";
  let hubServe: Serve | undefined;
  let memberServe: Serve | undefined;

  const step = async (name: string, fn: () => Promise<void>) => {
    const started = performance.now();
    const s: Step = { step: name, ok: true, ms: 0 };
    try {
      await fn();
    } catch (error) {
      s.ok = false;
      s.error = String((error as Error)?.stack ?? error).slice(0, 4000);
    }
    s.ms = Math.round(performance.now() - started);
    steps.push(s);
    console.log(JSON.stringify(s));
    if (!s.ok) throw new Error("step failed: " + name);
  };
  // Through the Hub serve, as its admin.
  const viaHub = (args: string[], options: { fail?: boolean } = {}) =>
    swamp(base, [...args, "--server", HUB, "--token-file", adminFile], options);
  const run = async (
    method: string,
    inputs: Record<string, string | boolean> = {},
    options: { fail?: boolean } = {},
  ) => {
    const result = await viaHub([
      "behavior",
      "run",
      BEHAVIOR,
      method,
      ...Object.entries(inputs).flatMap(([k, v]) => [
        "--input",
        k + "=" + v,
      ]),
    ], options);
    return result;
  };
  /** Run a method that must fail, and check why. */
  const refused = async (
    method: string,
    inputs: Record<string, string>,
    why: RegExp,
  ) => {
    const { failure } = await run(method, inputs, { fail: true });
    assert.match(
      failure,
      why,
      method + " failed for another reason: " + failure.slice(-1500),
    );
  };
  const record = async (spec: string, name: string) => {
    const found = await viaHub([
      "data",
      "query",
      'model("' + BEHAVIOR + '") && specName == "' + spec + '" && name == "' +
      name + '"',
      "--select",
      "content",
    ]);
    return found?.results?.[0] ?? null;
  };
  /** Read a vault key: the test's own read, kept out of the transcript. */
  const readVault = async (key: string) => {
    const out = await swamp(base, [
      "vault",
      "read-secret",
      VAULT,
      key,
      "--force",
      "--server",
      HUB,
      "--token-file",
      adminFile,
    ], { keep: false });
    const value = typeof out === "string"
      ? out
      : out?.value ?? out?.secret ?? out?.stdout?.trim();
    assert(typeof value === "string" && value.length > 0, "no vault value");
    return value as string;
  };
  const vaultHas = async (key: string) => {
    const out = await swamp(base, [
      "vault",
      "list-keys",
      VAULT,
      "--server",
      HUB,
      "--token-file",
      adminFile,
    ]);
    return JSON.stringify(out).includes('"' + key + '"');
  };

  let summary: Summary | undefined;
  try {
    await step(
      "hub repo: serve.yaml v2, federation.role hub, token auth",
      async () => {
        await swamp(base, ["repo", "init", "hub", "--tool", "none"]);
        await Deno.writeTextFile(
          hub + "/.swamp/serve.yaml",
          "version: 2\nfederation:\n  role: hub\n",
        );
        const ext = hub + "/extensions/models/federation";
        await Deno.mkdir(ext, { recursive: true });
        for (const f of ["federation.ts", "hub_cli.ts"]) {
          await Deno.copyFile(here(f), ext + "/" + f);
        }
        await swamp(hub, ["vault", "create", "local_encryption", VAULT]);
        await swamp(hub, [
          "access",
          "token",
          "mint",
          "admin",
          "--principal",
          "user:admin",
          "--duration",
          "1d",
        ]);
        const revealed = await swamp(hub, [
          "access",
          "token",
          "reveal",
          "admin",
          "--force",
        ], { keep: false });
        assert(
          typeof revealed.token === "string" && revealed.token.length > 20,
        );
        audit.add("hub admin token", revealed.token);
        await Deno.writeTextFile(adminFile, revealed.token, { mode: 0o600 });
        await swamp(hub, [
          "behavior",
          "create",
          "@ehazlett/swamp/federation",
          BEHAVIOR,
          "--global-arg",
          "server=" + HUB,
          "--global-arg",
          "tokenFile=" + adminFile,
        ]);
        hubServe = await Serve.start(hub, HUB_PORT, [
          "--auth-mode",
          "token",
          "--admins",
          "user:admin",
        ]);
      },
    );

    let token1 = "";
    await step(
      "mintToken puts the join token into the vault only",
      async () => {
        const out = await run("mintToken", {
          member: "m1",
          duration: "10m",
          vault: VAULT,
          key: "join-m1",
        });
        assert(out.dataArtifacts?.length === 1, "one record");
        token1 = await readVault("join-m1");
        audit.add("join token m1", token1);
        const r = await record("token", "token-m1");
        assert.equal(r.memberName, "m1");
        assert.equal(r.state, "unused");
        assert.deepEqual(r.vault, { vault: VAULT, key: "join-m1" });
        assert.equal(r.sha256, await digest(token1));
        const ttl = Date.parse(r.expiresAt) - Date.now();
        assert(ttl > 8 * 60000 && ttl <= 10 * 60000, "expiry is 10 minutes");
        assert.deepEqual(
          Object.keys(r).sort(),
          [
            "createdAt",
            "expiresAt",
            "memberId",
            "memberName",
            "revokedAt",
            "sha256",
            "state",
            "usedAt",
            "vault",
            "vaultKeyDeleted",
          ],
        );
      },
    );

    await step(
      "listTokens records the unused token without plaintext",
      async () => {
        await run("listTokens");
        const r = await record("tokens", "tokens");
        const t = r.tokens.find((x: { memberName: string }) =>
          x.memberName === "m1"
        );
        assert.equal(t.state, "unused");
      },
    );

    await step(
      "a member serve joins the Hub with the vaulted token",
      async () => {
        await swamp(base, ["repo", "init", "member", "--tool", "none"]);
        // The member's side of delivery; serve/deliverSecret does this over SSH.
        await Deno.writeTextFile(joinFile, token1, { mode: 0o600 });
        await swamp(member, [
          "serve",
          "hub",
          "join",
          HUB,
          "--token-file",
          joinFile,
        ]);
        memberServe = await Serve.start(member, MEMBER_PORT);
        const deadline = Date.now() + 60000;
        for (;;) {
          const got = await viaHub(["serve", "member", "get", "m1"])
            .catch(() => null);
          if (got?.member?.status === "online") break;
          assert(Date.now() < deadline, "the member never came online");
          await new Promise((r) => setTimeout(r, 500));
        }
      },
    );

    await step(
      "getMember and listMembers read the member's status",
      async () => {
        await run("getMember", { member: "m1" });
        const r = await record("member", "member-m1");
        assert.equal(r.member.name, "m1");
        assert.equal(r.member.role, "member");
        assert.equal(r.member.status, "online");
        assert.equal(r.member.fingerprint.federationRole, "member");
        assert.equal(r.member.fingerprint.swampVersion, release.version);
        assert(r.member.instances.length >= 1);
        await run("listMembers");
        const all = await record("members", "members");
        const names = all.members.map((m: { name: string }) => m.name).sort();
        assert.deepEqual(names, ["hub", "m1"]);
        await run("listTokens");
        const tokens = await record("tokens", "tokens");
        const t = tokens.tokens.find((x: { memberName: string }) =>
          x.memberName === "m1"
        );
        assert.equal(t.state, "used");
        assert.equal(t.memberId, r.member.memberId);
      },
    );

    await step("getMember records an unknown member as null", async () => {
      await run("getMember", { member: "nobody" });
      const r = await record("member", "member-nobody");
      assert.equal(r.member, null);
    });

    await step(
      "revokeToken revokes and deletes the vault key it minted",
      async () => {
        await run("mintToken", { member: "m2", vault: VAULT, key: "join-m2" });
        const token2 = await readVault("join-m2");
        audit.add("join token m2", token2);
        await run("revokeToken", { member: "m2" });
        const r = await record("token", "token-m2");
        assert.equal(r.state, "revoked");
        assert.equal(r.vaultKeyDeleted, true);
        assert.equal(r.sha256, await digest(token2));
        assert(!(await vaultHas("join-m2")), "the vault key is still there");
        // A revoked token cannot be revoked again; swamp says why.
        await refused("revokeToken", { member: "m2" }, /token_not_unused/);
      },
    );

    await step(
      "revokeToken keeps a vault key rewritten since the mint",
      async () => {
        await run("mintToken", { member: "m3", vault: VAULT, key: "join-m3" });
        audit.add("join token m3", await readVault("join-m3"));
        await swamp(base, [
          "vault",
          "put",
          VAULT,
          "join-m3",
          "--force",
          "--server",
          HUB,
          "--token-file",
          adminFile,
        ], { stdin: "replaced-by-an-operator-" + crypto.randomUUID() });
        await run("revokeToken", { member: "m3" });
        const r = await record("token", "token-m3");
        assert.equal(r.state, "revoked");
        assert.equal(r.vaultKeyDeleted, false);
        assert(await vaultHas("join-m3"));
      },
    );

    await step("mintToken into a missing vault mints nothing", async () => {
      await refused("mintToken", {
        member: "m4",
        vault: "no-such-vault",
        key: "join-m4",
      }, /no vault named no-such-vault/);
      const tokens = await viaHub(["serve", "member", "token", "list"]);
      assert(
        !tokens.tokens.some((t: { memberName: string }) =>
          t.memberName === "m4"
        ),
      );
    });

    await step(
      "mintToken refuses a bad name and duration before minting",
      async () => {
        await refused("mintToken", {
          member: "-bad",
          vault: VAULT,
          key: "k",
        }, /at \\"member\\"/);
        await refused("mintToken", {
          member: "m5",
          duration: "31d",
          vault: VAULT,
          key: "k",
        }, /at most 30d/);
        // swamp's own refusal, by its code and nothing more.
        await refused(
          "mintToken",
          { member: "hub", vault: VAULT, key: "k" },
          /swamp serve member: hub_name"/,
        );
        const tokens = await viaHub(["serve", "member", "token", "list"]);
        for (const name of ["-bad", "m5", "hub"]) {
          assert(
            !tokens.tokens.some((t: { memberName: string }) =>
              t.memberName === name
            ),
          );
        }
      },
    );

    await step(
      "removeMember removes the member; a repeat is a no-op",
      async () => {
        await run("removeMember", { member: "m1" });
        const r = await record("member", "member-m1");
        assert.equal(r.member.status, "removed");
        assert(r.member.removedAt);
        await run("removeMember", { member: "m1" });
        await run("getMember", { member: "m1" });
        const again = await record("member", "member-m1");
        assert.equal(again.member.status, "removed");
        // The member's records leave its token record as it was.
        const token = await record("token", "token-m1");
        assert.equal(token.memberName, "m1");
        assert.deepEqual(token.vault, { vault: VAULT, key: "join-m1" });
        await refused("removeMember", { member: "nobody" }, /not_found/);
      },
    );
  } finally {
    await memberServe?.stop();
    await hubServe?.stop();
  }

  await step(
    "secret audit: no token in anything stored or printed",
    async () => {
      let files = 0;
      const hits: string[] = [];
      const scan = async (root: string, skip: (p: string) => boolean) => {
        try {
          files += await audit.checkTree(root, skip);
        } catch (error) {
          hits.push(String((error as Error).message));
        }
      };
      // Everything the Hub repo holds: data, run records, logs, outputs,
      // definitions, the vault's encrypted store and the serve's own state.
      await scan(hub, () => false);
      // The member repo. Its serve read the join token from the file the
      // member side was given; that file is the delivery, not a record.
      await scan(member, () => false);
      for (const log of [hub + ".serve.log", member + ".serve.log"]) {
        try {
          await audit.checkFile(log);
          files++;
        } catch (error) {
          hits.push(String((error as Error).message));
        }
      }
      let lines = 0;
      for (const chunk of transcript) {
        lines += chunk.split("\n").length;
        const hit = audit.find(chunk);
        if (hit) {
          hits.push(
            "command output: " + hit.secret + " (" + hit.form + ")",
          );
        }
      }
      // The audit finds a copy put where a record would be.
      const planted = hub + "/.swamp/planted.json";
      const token = await Deno.readTextFile(joinFile).catch(() => "");
      let plantedFound = false;
      if (token) {
        await Deno.writeTextFile(planted, JSON.stringify({ x: btoa(token) }));
        try {
          await audit.checkFile(planted);
        } catch {
          plantedFound = true;
        }
        await Deno.remove(planted);
      }
      summary = {
        summary: true,
        steps: steps.length + 1,
        failed: steps.filter((s) => !s.ok).length,
        interfaces: nets,
        version,
        secrets: audit.names,
        files,
        transcript: lines,
        plantedFound,
        hits,
      };
      assert.deepEqual(hits, [], "secret audit hits");
      assert(plantedFound, "the audit missed a planted token");
      assert(files > 50, "the audit read too little");
    },
  );
  console.log(JSON.stringify(summary));
}

if (import.meta.main) {
  if (insideSandbox()) {
    await check();
  } else {
    const result = await sandbox(new URL(import.meta.url));
    console.log(result.stdout);
    if (result.code !== 0) {
      console.error(result.stderr.slice(-6000));
      Deno.exit(result.code);
    }
  }
}
