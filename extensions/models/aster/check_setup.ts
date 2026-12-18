/**
 * The offline acceptance of `@ehazlett/aster/aster-setup` on a fresh swamp.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_setup.ts
 *
 * Inside a harness sandbox (bubblewrap: no network but its own loopback, an
 * isolated HOME, no inherited serve settings) and with the pinned swamp build:
 *
 * 1. A fresh repo gets `@ehazlett/aster`, its dependencies, two provider
 *    packages and `@swamp/ssh` from a local extension source: the files each
 *    manifest ships, laid out as a pull lays them out. Its serve starts with
 *    token auth and no federation role.
 * 2. `aster-setup` runs through the serve. It finds both providers by type,
 *    creates their behaviors and Aster's own, and reports the role change as
 *    a manual step, which it does not take.
 * 3. The test sets `federation.role: hub` and restarts the serve.
 * 4. `swamp app approve @ehazlett/aster`, then the app's cluster query returns
 *    no records and the app's own fold makes no rows of them.
 * 5. A second `aster-setup` creates nothing and changes no behavior, data or
 *    vault, and finds nothing missing.
 * 6. The secret audit reads every file of the repo and the source, the serve
 *    logs and every line any command printed, for the admin token and a vault
 *    value, and checks that a planted copy is found.
 *
 * It prints one JSON line per step and one summary line. acceptance_test.ts
 * runs it.
 */
import assert from "node:assert/strict";
import {
  insideSandbox,
  repoRoot,
  sandbox,
  SSH_EXTENSION,
} from "../provider/contract/ssh_harness.ts";
import { Audit } from "../swamp/cluster/audit.ts";
import { TESTED_BUILD } from "./settings.ts";

export const PORT = 18481;
const HUB = "http://127.0.0.1:" + PORT;
const WORKFLOW = "@ehazlett/aster/aster-setup";
const SETUP = "aster-setup";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * The app's own cluster query and fold. Loaded at run time: the module's
 * types come from the app's SDK, which only the app's bun install has.
 */
interface ClusterList {
  clusterQuery: { predicate: string; limit: number };
  clusterRows(records: unknown[]): unknown[];
}
const appModule =
  new URL("../../apps/aster/src/clusters/clusters.ts", import.meta.url)
    .href;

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
  secrets: string[];
  files: number;
  transcript: number;
  plantedFound: boolean;
  hits: string[];
}

/** Every line any command here printed, for the audit. */
const transcript: string[] = [];

async function swamp(
  cwd: string,
  args: string[],
  options: { stdin?: string; keep?: boolean; json?: boolean } = {},
) {
  const child = new Deno.Command("swamp", {
    cwd,
    args: options.json === false ? args : [...args, "--json"],
    signal: AbortSignal.timeout(300000),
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
  // A command that prints a secret on purpose is the test's own read.
  if (options.keep !== false) transcript.push(out, err);
  if (!result.success) {
    throw new Error(
      "swamp " + args.slice(0, 4).join(" ") + " exited " + result.code +
        (options.keep === false
          ? ""
          : ":\n" + out.slice(-3000) + err.slice(-3000)),
    );
  }
  if (options.json === false) return { stdout: out, stderr: err };
  try {
    return JSON.parse(out);
  } catch {
    return { stdout: out, stderr: err };
  }
}

async function interfaces() {
  const out = await new Deno.Command("cat", { args: ["/proc/net/dev"] })
    .output();
  return text(out.stdout).split("\n").filter((l) => l.includes(":"))
    .map((l) => l.split(":")[0].trim());
}

async function waitReady(port: number) {
  const deadline = Date.now() + 90000;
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
  private constructor(child: Deno.ChildProcess) {
    this.#child = child;
  }
  static async start(dir: string, log: string) {
    const file = await Deno.open(log, {
      write: true,
      create: true,
      append: true,
    });
    const child = new Deno.Command("swamp", {
      cwd: dir,
      args: [
        "serve",
        "--port",
        String(PORT),
        "--host",
        "127.0.0.1",
        "--no-schedule",
        "--auth-mode",
        "token",
        "--admins",
        "user:admin",
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    child.stdout.pipeTo(file.writable, { preventClose: true }).catch(() => {});
    child.stderr.pipeTo(file.writable).catch(() => {});
    await waitReady(PORT);
    return new Serve(child);
  }
  async stop() {
    try {
      this.#child.kill("SIGTERM");
    } catch { /* gone */ }
    await this.#child.status;
  }
}

// ---- The local source: what a pull of each package installs ----

const here = (path: string) => new URL(path, import.meta.url).pathname;

/** The relative imports of a TypeScript file. */
async function imports(file: string) {
  const source = await Deno.readTextFile(file);
  const found = new Set<string>();
  for (const m of source.matchAll(/from\s+"(\.{1,2}\/[^"]+\.ts)"/g)) {
    found.add(new URL(m[1], "file://" + file).pathname);
  }
  return [...found];
}

/** Copy a model file and every file it imports, keeping relative paths. */
async function copyModel(file: string, from: string, to: string) {
  const seen = new Set<string>();
  const queue = [file];
  while (queue.length) {
    const next = queue.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    assert(next.startsWith(from + "/"), "import outside the source: " + next);
    const dest = to + next.slice(from.length);
    await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.copyFile(next, dest);
    queue.push(...await imports(next));
  }
}

async function copyTree(from: string, to: string) {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    if (entry.isDirectory) {
      await copyTree(from + "/" + entry.name, to + "/" + entry.name);
    } else await Deno.copyFile(from + "/" + entry.name, to + "/" + entry.name);
  }
}

/** The `models:`, `reports:` and `workflows:` lists of a manifest. */
async function manifestLists(dir: string) {
  const lines = (await Deno.readTextFile(dir + "/manifest.yaml")).split("\n");
  const lists: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of lines) {
    const head = /^([a-zA-Z]+):\s*$/.exec(line);
    if (head) {
      current = head[1];
      lists[current] = [];
      continue;
    }
    const item = /^\s+-\s+"?([^"]+)"?\s*$/.exec(line);
    if (item && current) lists[current].push(item[1]);
    else if (/^\S/.test(line)) current = null;
  }
  return lists;
}

/**
 * Lay out the packages as one local source: every model and report a
 * manifest lists, with the files they import, every workflow it lists, the
 * built app, and the pulled `@swamp/ssh`.
 */
async function stageSource(stage: string) {
  const root = here("../../").replace(/\/$/, "");
  const packages = [
    "aster",
    "swamp/cluster",
    "swamp/serve",
    "swamp/federation",
    "provider/ssh",
  ];
  for (const pkg of packages) {
    const dir = root + "/models/" + pkg;
    const lists = await manifestLists(dir);
    const byManifest = /^\s+base:\s+manifest\s*$/m.test(
      await Deno.readTextFile(dir + "/manifest.yaml"),
    );
    // paths.base: manifest resolves from the manifest; otherwise each kind
    // resolves from its typed directory.
    const from = (kind: string, file: string) =>
      byManifest ? dir + "/" + file : root + "/" + kind + "/" + file;
    for (const kind of ["models", "reports"]) {
      for (const file of lists[kind] ?? []) {
        await copyModel(from(kind, file), root, stage + "/extensions");
      }
    }
    for (const file of lists.workflows ?? []) {
      await Deno.mkdir(stage + "/extensions/workflows", { recursive: true });
      await Deno.copyFile(
        from("workflows", file),
        stage + "/extensions/workflows/" +
          file.slice(file.lastIndexOf("/") + 1),
      );
    }
  }
  // A second provider type in another collective: the contract's fixture.
  await copyModel(
    root + "/models/provider/contract/fixture_provider.ts",
    root,
    stage + "/extensions",
  );
  // The app as a pull installs it: app.yaml and the built dist/.
  const app = here("../../apps/aster");
  try {
    await Deno.stat(app + "/dist/index.html");
  } catch {
    throw new Error("the app is not built: run `deno task test:aster` first");
  }
  await Deno.mkdir(stage + "/extensions/apps/aster", { recursive: true });
  await Deno.copyFile(
    app + "/app.yaml",
    stage + "/extensions/apps/aster/app.yaml",
  );
  await copyTree(app + "/dist", stage + "/extensions/apps/aster/dist");
  // The pinned @swamp/ssh, pulled once into a checkout.
  const roots = [repoRoot()];
  try {
    const link = Deno.readTextFileSync(repoRoot() + ".git");
    const main = /^gitdir: (.+)\/\.git\/worktrees\//.exec(link);
    if (main) roots.push(main[1] + "/");
  } catch { /* not a worktree */ }
  for (const root of roots) {
    const pulled = root + ".swamp/pulled-extensions/" + SSH_EXTENSION.name;
    try {
      const manifest = await Deno.readTextFile(pulled + "/manifest.yaml");
      assert(manifest.includes(SSH_EXTENSION.version));
      await copyTree(pulled + "/models", stage + "/extensions/models/ssh");
      return;
    } catch { /* next */ }
  }
  throw new Error(SSH_EXTENSION.name + " is not pulled in a checkout");
}

// ---- The check ----

/** The provider entries the first run gets: names and settings, no secret. */
function providerEntries(base: string) {
  const classes = [
    { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
    { name: "large", cpus: 8, memoryMb: 16384, diskGb: 160 },
  ];
  return [
    {
      name: "hosts",
      type: "@ehazlett/provider/ssh",
      globalArguments: {
        fleet: "hosts-fleet",
        key: { vault: "aster", key: "fleet-key" },
        sizeClasses: classes,
      },
    },
    {
      name: "loop",
      type: "@test/provider",
      globalArguments: {
        stateDir: base + "/loop-state",
        fleet: "loop-fleet",
        address: "127.0.0.1",
        port: 2222,
        user: "aster",
        hostKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHVYq8dEWxNP0ACYG0z3p9ytcNbAD3HXUH54NHMbOqdS",
        authorizedKeys: base + "/loop-state/authorized_keys",
      },
    },
  ];
}

const OWN = [
  "aster-size-small",
  "aster-size-medium",
  "aster-size-large",
  "aster-vault-ssh-keys",
  "aster-vault-join-tokens",
  "aster-vault-serve-secrets",
  "aster-ssh-key-policy",
];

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
  assert.equal(version, "swamp " + TESTED_BUILD, "not the pinned swamp");

  const hub = base + "/hub";
  const stage = base + "/source";
  const adminFile = base + "/hub-admin-token";
  const log = base + "/hub.serve.log";
  let serve: Serve | undefined;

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
  const viaHub = (args: string[], options: { json?: boolean } = {}) =>
    swamp(base, [...args, "--server", HUB, "--token-file", adminFile], options);
  const record = async (behavior: string, spec: string, name = spec) => {
    const found = await viaHub([
      "data",
      "query",
      'model("' + behavior + '") && specName == "' + spec + '" && name == "' +
      name + '"',
      "--select",
      "content",
    ]);
    return found?.results?.[0] ?? null;
  };
  const runSetup = (inputs: string[]) =>
    viaHub(["workflow", "run", WORKFLOW, ...inputs], { json: false });
  /** What a repeat run must leave as it was. */
  const snapshot = async () => {
    const defs: Record<string, unknown> = {};
    for (const name of ["hosts", "loop", ...OWN]) {
      const got = await viaHub(["behavior", "get", name]);
      defs[name] = {
        id: got.id,
        type: got.type,
        version: got.version,
        globalArguments: got.globalArguments,
      };
    }
    const data: Record<string, unknown> = {};
    for (const name of ["hosts", "loop", ...OWN]) {
      const listed = await viaHub(["data", "list", name]);
      data[name] = JSON.stringify(listed);
    }
    const vault = await viaHub(["vault", "list-keys", "aster"]);
    return { defs, data, vault };
  };

  let summary: Summary | undefined;
  let first = "";
  try {
    await step(
      "a fresh swamp gets @ehazlett/aster and two providers from a local source",
      async () => {
        await stageSource(stage);
        await swamp(base, ["repo", "init", "hub", "--tool", "none"]);
        await swamp(hub, ["extension", "source", "add", stage]);
        const apps = await swamp(hub, ["app", "list"]);
        const app = apps.apps.find((a: { name: string }) =>
          a.name === "@ehazlett/aster"
        );
        assert(app, "the app is not installed");
        assert.equal(app.state, "pending");
        assert.equal(app.built, true);
        const types = await swamp(hub, ["behavior", "type", "search", "aster"]);
        const names = types.results.map((t: { normalized: string }) =>
          t.normalized
        );
        for (
          const t of [
            "@ehazlett/aster/setup",
            "@ehazlett/aster/size-class",
            "@ehazlett/aster/vault-ref",
            "@ehazlett/aster/ssh-key-policy",
          ]
        ) assert(names.includes(t), t + " is not installed");
        // The vault the references name, with a value the audit looks for.
        await swamp(hub, ["vault", "create", "local_encryption", "aster"]);
        const secret = "aster-fleet-key-" + crypto.randomUUID() +
          crypto.randomUUID();
        audit.add("vault value", secret);
        await swamp(hub, ["vault", "put", "aster", "fleet-key"], {
          stdin: secret,
        });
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
        audit.add("admin token", revealed.token);
        await Deno.writeTextFile(adminFile, revealed.token, { mode: 0o600 });
        serve = await Serve.start(hub, log);
        const fp = await swamp(hub, ["serve", "fingerprint"]);
        assert.equal(fp.fingerprint.federationRole, "none");
      },
    );

    await step(
      "aster-setup checks, creates by type, and prints the role change as manual",
      async () => {
        const out = await runSetup([
          "--input",
          "providers:json=" + JSON.stringify(providerEntries(base)),
        ]);
        first = out.stdout + out.stderr;
        assert.match(first, /federation\.role: hub/, "no role step printed");
        assert.match(first, /Restart the serve/, "no restart step printed");
        const checks = await record(SETUP, "checks");
        assert.equal(checks.build.found, TESTED_BUILD);
        assert.equal(checks.build.status, "tested");
        assert.equal(
          checks.platform.ok,
          true,
          "platform " + checks.platform.found,
        );
        assert.equal(checks.federation.role, "none");
        assert.equal(checks.federation.ok, false);
        const ensure = await record(SETUP, "ensure");
        const actions = Object.fromEntries(
          ensure.items.map((i: { name: string; action: string }) => [
            i.name,
            i.action,
          ]),
        );
        for (const name of ["hosts", "loop", ...OWN]) {
          assert.equal(actions[name], "created", name + ": " + actions[name]);
        }
        const types = ensure.providerTypes.map((t: { type: string }) => t.type)
          .sort();
        assert.deepEqual(types, [
          "@ehazlett/provider/ssh",
          "@test/provider",
        ]);
        const fit = Object.fromEntries(
          ensure.sizeFits.map((
            s: { sizeClass: string; providers: string[] },
          ) => [
            s.sizeClass,
            s.providers.sort(),
          ]),
        );
        assert.deepEqual(fit, {
          small: ["hosts", "loop"],
          medium: ["hosts"],
          large: ["hosts"],
        });
        assert(ensure.vaults.every((v: { exists: boolean }) => v.exists));
        const missing = await record(SETUP, "missing");
        assert.equal(missing.complete, false);
        assert.equal(missing.items.length, 1, JSON.stringify(missing.items));
        assert.match(missing.items[0].what, /Federation role is none/);
        assert.equal(missing.manualSteps.length, 2);
        // Created as behaviors of their types, settings as given.
        const hosts = await viaHub(["behavior", "get", "hosts"]);
        assert.equal(hosts.type, "@ehazlett/provider/ssh");
        assert.deepEqual(hosts.globalArguments.key, {
          vault: "aster",
          key: "fleet-key",
        });
        const policy = await record("aster-ssh-key-policy", "policy");
        assert.deepEqual(policy, {
          scope: "cluster",
          algorithm: "ed25519",
          vaultRef: "aster-vault-ssh-keys",
          keyPattern: "ssh-{environment}-{cluster}",
        });
        const vault = await record("aster-vault-ssh-keys", "vaultRef");
        assert.equal(vault.vault, "aster");
        assert.equal(vault.exists, true);
        const report = await viaHub([
          "report",
          "get",
          "@ehazlett/aster/setup-report",
          "--model",
          SETUP,
        ]);
        assert.match(
          JSON.stringify(report),
          /federation:\\n\s+role: hub/,
          JSON.stringify(report).slice(0, 1500),
        );
        // The serve.yaml is as it was: setup changed no role.
        const fp = await swamp(hub, ["serve", "fingerprint"]);
        assert.equal(fp.fingerprint.federationRole, "none");
      },
    );

    await step(
      "the person sets federation.role hub and restarts the serve",
      async () => {
        await serve?.stop();
        serve = undefined;
        await Deno.writeTextFile(
          hub + "/.swamp/serve.yaml",
          "version: 2\nfederation:\n  role: hub\n",
        );
        serve = await Serve.start(hub, log);
        const members = await viaHub(["serve", "member", "list"]);
        assert(
          JSON.stringify(members).includes('"hub"'),
          "the serve is not a hub: " + JSON.stringify(members).slice(0, 500),
        );
      },
    );

    await step(
      "swamp app approve @ehazlett/aster, and the cluster list is empty",
      async () => {
        const { clusterQuery, clusterRows } = await import(
          appModule
        ) as ClusterList;
        await viaHub(["app", "approve", "@ehazlett/aster", "--yes"]);
        const apps = await viaHub(["app", "list"]);
        const app = apps.apps.find((a: { name: string }) =>
          a.name === "@ehazlett/aster"
        );
        assert.equal(app.state, "enabled", JSON.stringify(app));
        assert.equal(app.approvedBy, "user:admin");
        const found = await viaHub([
          "data",
          "query",
          clusterQuery.predicate,
          "--limit",
          String(clusterQuery.limit),
        ]);
        assert.deepEqual(
          found.results,
          [],
          JSON.stringify(found).slice(0, 800),
        );
        assert.deepEqual(clusterRows(found.results), []);
        // The same query over another type does find records: the empty
        // list is the clusters', not a query that matches nothing.
        const control = await viaHub([
          "data",
          "query",
          clusterQuery.predicate.replace(
            "@ehazlett/swamp/cluster",
            "@ehazlett/aster/size-class",
          ),
        ]);
        assert.equal(control.results.length, 3);
      },
    );

    await step("a repeat aster-setup changes nothing", async () => {
      const before = await snapshot();
      const out = await runSetup([
        "--input",
        "providers:json=" + JSON.stringify(providerEntries(base)),
      ]);
      const after = await snapshot();
      assert.deepEqual(after, before);
      const ensure = await record(SETUP, "ensure");
      for (const item of ensure.items) {
        assert.equal(item.action, "exists", item.name + ": " + item.action);
      }
      const checks = await record(SETUP, "checks");
      assert.equal(checks.federation.role, "hub");
      const missing = await record(SETUP, "missing");
      assert.deepEqual(missing.items, []);
      assert.deepEqual(missing.manualSteps, []);
      assert.equal(missing.complete, true);
      assert.match(out.stdout + out.stderr, /Nothing is missing/);
    });
  } finally {
    await serve?.stop();
  }

  await step(
    "secret audit: no token or vault value in anything stored or printed",
    async () => {
      let files = 0;
      const hits: string[] = [];
      for (const root of [hub, stage]) {
        try {
          files += await audit.checkTree(root, () => false);
        } catch (error) {
          hits.push(String((error as Error).message));
        }
      }
      try {
        await audit.checkFile(log);
        files++;
      } catch (error) {
        hits.push(String((error as Error).message));
      }
      let lines = 0;
      for (const chunk of transcript) {
        lines += chunk.split("\n").length;
        const hit = audit.find(chunk);
        if (hit) {
          hits.push("command output: " + hit.secret + " (" + hit.form + ")");
        }
      }
      const planted = hub + "/.swamp/planted.json";
      const token = await Deno.readTextFile(adminFile);
      let plantedFound = false;
      await Deno.writeTextFile(planted, JSON.stringify({ x: btoa(token) }));
      try {
        await audit.checkFile(planted);
      } catch {
        plantedFound = true;
      }
      await Deno.remove(planted);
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
      assert(first.length > 0);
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
