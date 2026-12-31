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
 *    creates their behaviors and Aster's own, writes the packaged dashboard
 *    themes into the repo (the serve's theme index lists all of them, with no
 *    error and no default), and reports the role change as a manual step,
 *    which it does not take.
 * 3. The test sets `federation.role: hub` and restarts the serve.
 * 4. `swamp app approve @ehazlett/aster`, then the app's cluster query returns
 *    no records and the app's own fold makes no rows of them.
 *    With a `template` input it also makes aster-revisions and the cluster
 *    template, whose `check` finds the loop provider's catalog.
 * 5. A second `aster-setup` creates nothing and changes no behavior, data,
 *    vault or theme, and finds nothing missing.
 * 6. The secret audit reads every file of the repo and the source, the serve
 *    logs and every line any command printed, for the admin token and a vault
 *    value, and checks that a planted copy is found.
 *
 * It prints one JSON line per step and one summary line. acceptance_test.ts
 * runs it.
 */
import assert from "node:assert/strict";
import { hubPackages, stageSource } from "./stage_source.ts";
import { insideSandbox, sandbox } from "../provider/contract/ssh_harness.ts";
import { Audit } from "../swamp/cluster/audit.ts";
import { TESTED_BUILD } from "./settings.ts";
import { PACKAGED_THEMES } from "./themes_packaged.ts";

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
        // As on the Hub: swamp serves dashboard themes only with it.
        "--dashboard",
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
      type: "@ehazlett/aster/provider/ssh",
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
  "aster-revisions",
  "aster-providers",
  "aster-cluster-template",
];

/** The cluster template setup makes: names and vault references only. */
const template = (base: string) => ({
  stateRoot: base.replace(/\/+$/, "") + "/aster-clusters",
  live: false,
  hub: "http://127.0.0.1:9",
  hubName: "aster-test",
  memberToken: {
    club: { vault: "aster", key: "member-club" },
    signin: { vault: "aster", key: "member-signin" },
  },
  tlsVault: "aster",
  profiles: { stable: TESTED_BUILD },
  providers: { loop: {} },
});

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

  /** The serve's theme index: every packaged theme, no error, no default. */
  const assertServedThemes = async () => {
    for (const t of PACKAGED_THEMES) {
      assert.equal(
        await Deno.readTextFile(
          hub + "/dashboard-themes/" + t.id + "/theme.yaml",
        ),
        t.yaml,
      );
    }
    const r = await fetch(HUB + "/dashboard-theme");
    assert.equal(r.status, 200);
    const index = await r.json();
    assert.deepEqual(index.errors, [], JSON.stringify(index.errors));
    assert.deepEqual(
      index.themes.map((t: { id: string; label: string }) => [t.id, t.label]),
      PACKAGED_THEMES.map((t) => [t.id, t.label]).sort((a, b) =>
        a[0].localeCompare(b[0])
      ),
    );
    assert.equal(index.default, null);
    assert.equal(index.locked, false);
  };

  let summary: Summary | undefined;
  let first = "";
  try {
    await step(
      "a fresh swamp gets @ehazlett/aster and two providers from a local source",
      async () => {
        await stageSource(
          stage,
          [...hubPackages, "provider/ssh"],
          // A second provider type in another collective: the fixture.
          ["provider/contract/fixture_provider.ts"],
        );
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
          "--input",
          "template:json=" + JSON.stringify(template(base)),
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
          "@ehazlett/aster/provider/ssh",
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
        // The themes are in the hub's repo, and its serve loads every one.
        const themes = await record(SETUP, "themes");
        assert.deepEqual(
          themes.items.map((i: { id: string; action: string }) => i.action),
          PACKAGED_THEMES.map(() => "installed"),
          JSON.stringify(themes.items),
        );
        await assertServedThemes();
        const missing = await record(SETUP, "missing");
        assert.equal(missing.complete, false);
        assert.equal(missing.items.length, 1, JSON.stringify(missing.items));
        assert.match(missing.items[0].what, /Federation role is none/);
        // The role, the restart, and a hint: neither provider here gives a
        // cluster a public address.
        assert.equal(missing.manualSteps.length, 3);
        assert.match(missing.manualSteps[2], /^Optional.*public address/);
        // Created as behaviors of their types, settings as given.
        const hosts = await viaHub(["behavior", "get", "hosts"]);
        assert.equal(hosts.type, "@ehazlett/aster/provider/ssh");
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
        "--input",
        "template:json=" + JSON.stringify(template(base)),
      ]);
      const after = await snapshot();
      assert.deepEqual(after, before);
      const ensure = await record(SETUP, "ensure");
      for (const item of ensure.items) {
        assert.equal(item.action, "exists", item.name + ": " + item.action);
      }
      const themes = await record(SETUP, "themes");
      for (const item of themes.items) {
        assert.equal(item.action, "current", item.id + ": " + item.action);
      }
      await assertServedThemes();
      const checks = await record(SETUP, "checks");
      assert.equal(checks.federation.role, "hub");
      const missing = await record(SETUP, "missing");
      assert.deepEqual(missing.items, []);
      // Only the hint is left, and it holds nothing up.
      assert.equal(missing.manualSteps.length, 1);
      assert.match(missing.manualSteps[0], /^Optional/);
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
