/**
 * The offline acceptance of connecting a provider on a swamp that has none.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_providers.ts
 *
 * With the pinned swamp build, in a new directory under TMPDIR, and a fake Nox
 * on loopback:
 *
 * 1. A fresh swamp gets Aster, its dependencies and the Nox provider. Its serve
 *    starts, and `aster-setup` runs without a word about a provider. It says
 *    that there is none.
 * 2. The guide's own commands, run by a shell as they are written, store the
 *    token, check it and connect the provider through the serve.
 * 3. A second provider is connected as the app does it: with the token as an
 *    argument of the method. A wrong token connects nothing.
 * 4. A credential is replaced, and one that does not work is not.
 * 5. No token is in any file of the swamp, in the serve's log or in any output.
 *
 * It prints one JSON line per step. providers_acceptance_test.ts runs it.
 */
import assert from "node:assert/strict";
import { Fake, TOKEN } from "../provider/nox/nox_fixture.ts";
import type { Connection } from "./providers.ts";
import type { Guide } from "./provider_guide.ts";
import { TESTED_BUILD } from "./settings.ts";
import { hubPackages, stageSource } from "./stage_source.ts";

const PORT = 18483;
const HUB = "http://127.0.0.1:" + PORT;
const TYPE = "@ehazlett/aster/provider/nox";
const text = (b: Uint8Array) => new TextDecoder().decode(b);

export interface Step {
  step: string;
  ok: boolean;
  ms: number;
  error?: string;
}

const base = await Deno.makeTempDir({ prefix: "aster-providers-" });
const hub = base + "/hub";
const tokenFile = base + "/admin-token";
const log = base + "/serve.log";
const transcript: string[] = [];

async function run(
  command: string,
  args: string[],
  options: { cwd?: string; stdin?: string; secret?: boolean } = {},
) {
  const env = Deno.env.toObject();
  for (const name of Object.keys(env)) {
    if (/^SWAMP_(SERVE|SERVER)_/.test(name)) delete env[name];
  }
  const child = new Deno.Command(command, {
    args,
    cwd: options.cwd ?? base,
    clearEnv: true,
    env: {
      ...env,
      SWAMP_NO_TELEMETRY: "1",
      SWAMP_NO_INBOX_NOTICE: "1",
      SWAMP_SERVER_TOKEN_FILE: tokenFile,
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120000),
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(options.stdin ?? ""))
    .catch(() => {});
  await writer.close().catch(() => {});
  const out = await child.output();
  const [stdout, stderr] = [text(out.stdout), text(out.stderr)];
  if (!options.secret) transcript.push(stdout, stderr);
  if (!out.success) {
    throw new Error(
      command + " exited " + out.code +
        (options.secret
          ? ""
          : ":\n" + stdout.slice(-2500) + stderr.slice(-2500)),
    );
  }
  return stdout;
}
const swamp = async (args: string[], options = {}) => {
  const out = await run("swamp", [...args, "--json"], options);
  return JSON.parse(out.slice(Math.max(0, out.search(/^[{[]/m))));
};
const record = async (name: string) =>
  (await swamp([
    "data",
    "query",
    `model("aster-providers") && name == "${name}"`,
    "--select",
    "content",
    "--server",
    HUB,
  ])).results[0];
const method = (name: string, inputs: Record<string, unknown>) =>
  swamp([
    "behavior",
    "run",
    "aster-providers",
    name,
    ...Object.entries(inputs).flatMap((
      [k, v],
    ) => ["--input", k + ":json=" + JSON.stringify(v)]),
    "--server",
    HUB,
  ]);
const keys = async () => {
  const out = await swamp(["vault", "list-keys", "aster", "--server", HUB]);
  return JSON.stringify(out);
};

let failed = false;
async function step(name: string, fn: () => Promise<void>) {
  if (failed) return;
  const started = performance.now();
  const s: Step = { step: name, ok: true, ms: 0 };
  try {
    await fn();
  } catch (error) {
    failed = true;
    s.ok = false;
    s.error = String((error as Error)?.stack ?? error).slice(0, 5000);
  }
  s.ms = Math.round(performance.now() - started);
  console.log(JSON.stringify(s));
}

const fake = new Fake(base + "/fake", "fake");
let serve: Deno.ChildProcess | undefined;
try {
  const url = await fake.open();
  const wrong = "wrong-token-" + crypto.randomUUID();

  await step(
    "a fresh swamp has no provider, and says how to get one",
    async () => {
      assert.equal(
        (await run("swamp", ["--version"])).trim(),
        "swamp " + TESTED_BUILD,
      );
      await stageSource(base + "/source", [...hubPackages, "provider/nox"]);
      await swamp(["repo", "init", "hub", "--tool", "none"]);
      await swamp(["extension", "source", "add", base + "/source"], {
        cwd: hub,
      });
      await swamp(["vault", "create", "local_encryption", "aster"], {
        cwd: hub,
      });
      await swamp([
        "access",
        "token",
        "mint",
        "admin",
        "--principal",
        "user:admin",
        "--duration",
        "1d",
      ], { cwd: hub });
      const { token } = await swamp(
        ["access", "token", "reveal", "admin", "--force"],
        { cwd: hub, secret: true },
      );
      await Deno.writeTextFile(tokenFile, token, { mode: 0o600 });
      const file = await Deno.open(log, { create: true, append: true });
      serve = new Deno.Command("swamp", {
        cwd: hub,
        args: ["serve", "--port", String(PORT), "--host", "127.0.0.1"]
          .concat("--no-schedule", "--auth-mode", "token")
          .concat("--admins", "user:admin"),
        env: { SWAMP_NO_TELEMETRY: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      serve.stdout.pipeTo(file.writable, { preventClose: true }).catch(
        () => {},
      );
      serve.stderr.pipeTo(file.writable, { preventClose: true }).catch(
        () => {},
      );
      for (let i = 0;; i++) {
        const up = await fetch(HUB + "/ready").then(async (r) => {
          await r.body?.cancel();
          return r.ok;
        }, () => false);
        if (up) break;
        assert(i < 200, "the serve never became ready");
        await new Promise((r) => setTimeout(r, 200));
      }
      await run("swamp", [
        "workflow",
        "run",
        "@ehazlett/aster/aster-setup",
        "--input",
        "connections:json=" +
        JSON.stringify({ stateRoot: base + "/providers" }),
        "--server",
        HUB,
      ]);
      const [missing] = (await swamp([
        "data",
        "query",
        'model("aster-setup") && name == "missing"',
        "--select",
        "content",
        "--server",
        HUB,
      ])).results;
      assert(
        missing.items.some((i: { what: string }) =>
          /^No provider:/.test(i.what)
        ),
        JSON.stringify(missing.items),
      );
      const found = await record("providers");
      assert.deepEqual(found.existing, []);
      assert.deepEqual(
        found.forms.map((f: { provider: string }) => f.provider),
        [
          TYPE,
        ],
      );
    },
  );

  const answers = {
    url,
    project: "aster-test",
    network: "demo-lab",
    worker: "node-1",
    image: "debian-13",
  };
  await step("the guide's own commands connect a provider", async () => {
    await method("look", { server: HUB });
    const [guide] = (await record("providers")).guides as Guide[];
    for (const command of guide.steps.flatMap((s) => s.commands)) {
      let real = command.replaceAll("https://nox.example.com", url);
      for (const [k, label] of [["project"], ["network"], ["worker", "host"]]) {
        real = real.replaceAll(
          "<" + (label ?? k) + ">",
          answers[k as keyof typeof answers],
        );
      }
      await run("sh", ["-c", real], {
        stdin: /vault put/.test(real) ? TOKEN + "\n" : "",
      });
    }
    const checked = await record("checked");
    assert.deepEqual(checked.choices.project, [
      { value: "aster-test", label: "aster-test" },
    ]);
    const c = await record("connection-nox") as Connection;
    assert.equal(c.status, "connected", c.reason);
    const made = await swamp(["behavior", "get", "nox", "--server", HUB]);
    assert.equal(
      made.globalArguments.target.credentialRef,
      "vault:aster/nox-token",
    );
    // The fleet's hosts are an expression, not its text.
    const fleet = await Deno.readTextFile(
      (await swamp(["behavior", "get", "nox-ssh"], { cwd: hub })).path ??
        hub + "/models/@swamp/ssh/nox-ssh.yaml",
    );
    assert.match(fleet, /findBySpec\(\\?"nox\\?", \\?"sshHost\\?"\)/);
    assert(!/literal\(/.test(fleet), fleet);
  });

  await step(
    "the app's way connects one too, and a wrong token does not",
    async () => {
      await method("connect", {
        type: TYPE,
        name: "lab",
        answers,
        credentials: { token: wrong },
      });
      const no = await record("connection-lab") as Connection;
      assert.equal(no.status, "failed");
      assert.match(no.reason, /does not take this token/);
      assert(!/lab-token|aster-trying/.test(await keys()), await keys());
      await method("connect", {
        type: TYPE,
        name: "lab",
        answers,
        credentials: { token: TOKEN },
      });
      const yes = await record("connection-lab") as Connection;
      assert.equal(yes.status, "connected", yes.reason);
      const held = await keys();
      assert(/lab-token/.test(held) && !/aster-trying/.test(held), held);
    },
  );

  await step("a credential is replaced only by one that works", async () => {
    await assert.rejects(
      method("replaceCredential", {
        name: "lab",
        credentials: { token: wrong },
      }),
      /nothing was changed/,
    );
    await method("replaceCredential", {
      name: "lab",
      credentials: { token: TOKEN },
    });
    await swamp(["behavior", "run", "lab", "capabilities", "--server", HUB]);
  });

  await step("no token is in anything stored, logged or printed", async () => {
    serve!.kill("SIGTERM");
    await serve!.status;
    serve = undefined;
    const scan = async (
      dir: string,
    ): Promise<{ files: number; hits: string[] }> => {
      const total = { files: 0, hits: [] as string[] };
      for await (const e of Deno.readDir(dir)) {
        const path = dir + "/" + e.name;
        if (e.isDirectory) {
          const inner = await scan(path);
          total.files += inner.files;
          total.hits.push(...inner.hits);
        } else if (e.isFile && path !== tokenFile) {
          total.files++;
          const body = new TextDecoder("latin1").decode(
            await Deno.readFile(path),
          );
          if ([TOKEN, wrong].some((t) => body.includes(t))) {
            total.hits.push(path);
          }
        }
      }
      return total;
    };
    const { files, hits } = await scan(base);
    assert(files > 100, "only " + files + " files");
    assert.deepEqual(hits, []);
    assert(![TOKEN, wrong].some((t) => transcript.join("\n").includes(t)));
    // It would find one.
    await Deno.writeTextFile(hub + "/.swamp/planted", "x" + TOKEN);
    assert.equal((await scan(base)).hits.length, 1);
  });
} finally {
  serve?.kill("SIGTERM");
  await serve?.status;
  await fake.close();
  if (!Deno.env.get("KEEP")) await Deno.remove(base, { recursive: true });
  else console.error(base);
}
Deno.exit(failed ? 1 : 0);
