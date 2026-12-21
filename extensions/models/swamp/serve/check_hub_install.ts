/**
 * The offline check of `@ehazlett/swamp/serve-hub`. Inside the harness
 * sandbox it starts two sshds, a jump host that only relays and the machine
 * behind it, and a scratch swamp repo with the pinned `@swamp/ssh` and this
 * package. Every scenario runs the real behavior through the swamp CLI:
 * every command and file goes through `@swamp/ssh` with the jump host's
 * `ProxyCommand`, every secret through serve's delivery with the same one.
 *
 * The machine's system tools (systemctl, curl, useradd, apt-get, haproxy)
 * are fakes on the sshd's PATH that log what they were asked, and the
 * release is a synthetic archive whose `swamp` answers the few commands the
 * install runs. Everything else is real: files, modes, owners, digests, the
 * SSH routes and host keys.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-run check_hub_install.ts
 *
 * It prints one JSON line per scenario, then one for the secret scan.
 * hub_test.ts runs it.
 */
import assert from "node:assert/strict";
import {
  jumpProxyCommand,
  sshTarget,
} from "../../provider/contract/contract.ts";
import {
  generateKey,
  insideSandbox,
  Repo,
  Sshd,
} from "../../provider/contract/ssh_harness.ts";
import { inSlot } from "../test_plan.ts";
import {
  type HubSettingsInput,
  proxyConfig,
  serveUnit,
  serveYaml,
} from "./hub.ts";
import { hubSettings } from "./hub.ts";

const here = (file: string) => new URL(file, import.meta.url);
const VAULT = "default";
const VERSION = "20261218.000000.0-sha.00000000";
/** The fake device sign-in's code: it must stay out of every record. */
const DEVICE_CODE = "QWRT-" + crypto.randomUUID().slice(0, 8).toUpperCase();

export interface Line {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile) yield path;
  }
}

const sha256 = async (data: Uint8Array) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>),
  ).toHex();

async function sh(args: string[], cwd?: string) {
  const out = await new Deno.Command(args[0], {
    args: args.slice(1),
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(
    out.success,
    args.join(" ") + ": " + new TextDecoder().decode(out.stderr),
  );
}

async function executable(path: string, text: string) {
  await Deno.writeTextFile(path, text, { mode: 0o755 });
}

/** The fakes on the machine's PATH, and the synthetic release. */
async function machine(base: string) {
  const fakes = base + "/fakes";
  const state = base + "/state";
  const log = state + "/log";
  await Deno.mkdir(fakes);
  await Deno.mkdir(state);
  await Deno.writeTextFile(log, "");
  // The release: one file, `swamp`, answering what the install runs.
  const rel = base + "/release";
  await Deno.mkdir(rel);
  await executable(
    rel + "/swamp",
    `#!/bin/sh
case "$1" in
--version) echo "swamp ${VERSION}" ;;
repo) mkdir -p "$3/.swamp" ;;
serve)
  case "$2" in
  check-config)
    grep -q '^version: 2' .swamp/serve.yaml &&
      [ -s "$SWAMP_API_KEY_FILE" ] && [ -s "$SWAMP_OAUTH_CLIENT_SECRET_FILE" ] ||
      exit 1
    printf '{\\n  "passed": true,\\n  "wouldStart": true\\n}\\n' ;;
  fingerprint)
    role=$(sed -n 's/^  role: //p' .swamp/serve.yaml)
    printf '{\\n  "fingerprint": {\\n    "federationRole": "%s"\\n  }\\n}\\n' "\${role:-none}" ;;
  esac ;;
esac
`,
  );
  const archive = base + "/release.tar.gz";
  await sh(["tar", "-czf", archive, "-C", rel, "swamp"]);
  const archiveBytes = await Deno.readFile(archive);
  const binaryBytes = await Deno.readFile(rel + "/swamp");
  await executable(
    fakes + "/curl",
    `#!/bin/sh
out= url=
while [ $# -gt 0 ]; do
  case $1 in
  -o) out=$2; shift 2 ;;
  -w|--max-time|--proto|--proto-redir) shift 2 ;;
  --) url=$2; shift 2 ;;
  -*) shift ;;
  *) url=$1; shift ;;
  esac
done
echo "curl $url" >> ${log}
case $url in
https://*) cp ${archive} "$out" ;;
*:9091/ready) [ -f ${state}/active-swamp-hub ] || exit 7
  printf '{"ready":true,"instanceId":"inst-%s"}' "$(cat ${state}/active-swamp-hub)" ;;
*:9092/ready) [ -f ${state}/active-swamp-hub-device ] && [ -f ${state}/approved ] ||
    exit 7
  printf '{"ready":true,"instanceId":"dev-%s"}' "$(cat ${state}/active-swamp-hub-device)" ;;
*/api/v1/health) printf 401 ;;
*) exit 6 ;;
esac
`,
  );
  await executable(
    fakes + "/systemctl",
    `#!/bin/sh
echo "systemctl $*" >> ${log}
case $1 in
is-active) u=\${2%.service}
  if [ -f ${state}/active-$u ]; then echo active; else echo inactive; exit 3; fi ;;
restart) u=\${2%.service}
  n=$(( $(cat ${state}/restarts 2>/dev/null || echo 0) + 1 ))
  echo $n > ${state}/restarts; echo $n > ${state}/active-$u ;;
esac
`,
  );
  // The device sign-in's log line, while the device serve waits for it.
  await executable(
    fakes + "/journalctl",
    `#!/bin/sh
case "$*" in
*swamp-hub-device.service*)
  [ -f ${state}/active-swamp-hub-device ] && [ ! -f ${state}/approved ] &&
    echo "First-time OAuth setup — visit https://swamp-club.example/device?code=${DEVICE_CODE} and verify code: ${DEVICE_CODE}" ;;
esac
exit 0
`,
  );
  for (const tool of ["useradd", "runuser", "apt-get"]) {
    await executable(
      fakes + "/" + tool,
      `#!/bin/sh\necho "${tool} $*" >> ${log}\nexit 1\n`,
    );
  }
  await executable(
    fakes + "/haproxy",
    `#!/bin/sh\necho "HAProxy version 3.0.11-1 2025/01/01"\n`,
  );
  return {
    fakes,
    state,
    log,
    release: {
      version: VERSION,
      url: "https://artifacts.example.invalid/swamp/release.tar.gz",
      archiveSize: archiveBytes.length,
      archive: await sha256(archiveBytes),
      binarySize: binaryBytes.length,
      binary: await sha256(binaryBytes),
    },
  };
}

type Scenario = (b: Bench) => Promise<void>;
interface Bench {
  base: string;
  m: Awaited<ReturnType<typeof machine>>;
  settings: HubSettingsInput;
  secrets: { club: string; oauth: string };
  define(name: string, settings: unknown): Promise<void>;
  run(
    definition: string,
    method: string,
    inputs?: Record<string, string>,
  ): Promise<
    { success: boolean; out: string; record: Record<string, unknown> | null }
  >;
  log(): Promise<string[]>;
  restarts(): Promise<number>;
  jumpLog(): Promise<string>;
}

const steps = (record: Record<string, unknown> | null) =>
  Object.fromEntries(
    ((record?.steps ?? []) as {
      step: string;
      result: Record<string, unknown>;
    }[])
      .map((s) => [s.step, s.result]),
  );

export const scenarios: Record<string, Scenario> = {
  async "inspect reads the machine through the jump host and changes nothing"(
    b,
  ) {
    await b.define("hub", b.settings);
    const ran = await b.run("hub", "inspect");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(ran.record?.phase, "inspect");
    const probe = steps(ran.record).probe;
    assert.equal(probe.root, "none");
    assert.equal(probe.binary, "none");
    assert.equal(probe.repo, false);
    assert.equal(await b.restarts(), 0);
    assert.deepEqual(
      (await b.log()).filter((l) => !l.startsWith("systemctl is-active")),
      [],
    );
    // The jump host relayed it: sshd logs each direct-tcpip open.
    assert.match(await b.jumpLog(), /Accepted publickey/);
  },

  async "install puts the pinned serve, its config, secrets and units in place"(
    b,
  ) {
    const ran = await b.run("hub", "install");
    assert(ran.success, ran.out.slice(-3000));
    const s = hubSettings.parse(b.settings);
    const l = s.layout;
    const st = steps(ran.record);
    assert.equal(st.binary.binary, "installed");
    assert.equal(st.account.created, false);
    assert.equal(st.repo.repo, "created");
    assert.equal(st.check.federationRole, "hub");
    assert.equal(st.activate.activate, "restarted");
    assert.equal(st.ready.instanceId, "inst-1");
    assert.equal(st.ready.anonymousHealth, "401");
    // Files: exact text, 0600.
    const expect: [string, string][] = [
      [l.root + "/repo/.swamp/serve.yaml", serveYaml(s)],
      [l.unitDir + "/" + l.unit + ".service", serveUnit(s)],
      [l.proxyConfig, proxyConfig(s)],
    ];
    for (const [path, text] of expect) {
      assert.equal(await Deno.readTextFile(path), text, path);
      assert.equal((await Deno.stat(path)).mode! & 0o777, 0o600, path);
    }
    assert.equal(
      await sha256(await Deno.readFile(l.binary)),
      b.m.release.binary,
    );
    // Secrets: the vault's bytes, 0600 in the 0700 secrets directory.
    for (
      const [name, value] of [
        ["club-api-key", b.secrets.club],
        ["oauth-client-secret", b.secrets.oauth],
      ]
    ) {
      const path = l.root + "/secrets/" + name;
      assert.equal(await Deno.readTextFile(path), value);
      assert.equal((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
    assert.equal((await Deno.stat(l.root + "/secrets")).mode! & 0o777, 0o700);
    assert.equal((ran.record?.secrets as unknown[]).length, 2);
    const log = await b.log();
    for (
      const line of [
        "systemctl daemon-reload",
        "systemctl enable swamp-hub.service",
        "systemctl restart swamp-hub.service",
        "systemctl enable swamp-hub-proxy.service",
        "systemctl restart swamp-hub-proxy.service",
        "systemctl disable --now haproxy.service",
      ]
    ) assert(log.includes(line), line + " in " + log.join("|"));
    assert(!log.some((x) => /^(useradd|apt-get|runuser) /.test(x)));
  },

  async "a repeated install restarts nothing"(b) {
    const before = await b.restarts();
    const ran = await b.run("hub", "install");
    assert(ran.success, ran.out.slice(-2000));
    const st = steps(ran.record);
    assert.equal(st.binary.binary, "kept");
    assert.equal(st.repo.repo, "kept");
    assert.equal(st.activate.activate, "unchanged");
    assert.equal(await b.restarts(), before);
  },

  async "a changed setting restarts the serve"(b) {
    const before = await b.restarts();
    const changed = structuredClone(b.settings) as HubSettingsInput;
    changed.serve.trustedHosts = [...changed.serve.trustedHosts, "hub.example"];
    await b.define("hub-changed", changed);
    const ran = await b.run("hub-changed", "install");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(steps(ran.record).activate.activate, "restarted");
    assert(await b.restarts() > before);
    const s = hubSettings.parse(changed);
    assert.match(
      await Deno.readTextFile(s.layout.root + "/repo/.swamp/serve.yaml"),
      /hub\.example/,
    );
  },

  async "sources makes an archive the serve's one extension source"(b) {
    const stage = b.base + "/stage";
    await Deno.mkdir(stage + "/extensions/models/demo", { recursive: true });
    await Deno.writeTextFile(
      stage + "/extensions/models/demo/a.ts",
      "// demo\n",
    );
    const archive = b.base + "/sources.tar.gz";
    await sh(["tar", "-czf", archive, "-C", stage, "extensions"]);
    const sha = await sha256(await Deno.readFile(archive));
    const s = hubSettings.parse(b.settings);
    const before = await b.restarts();
    const ran = await b.run("hub", "sources", { archive, sha256: sha });
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(steps(ran.record).sources.changed, true);
    assert.equal(
      await Deno.readTextFile(s.layout.root + "/repo/.swamp-sources.yaml"),
      "sources:\n  - path: " + s.layout.root + "/sources/" + sha + "\n",
    );
    assert.equal(
      await Deno.readTextFile(
        s.layout.root + "/sources/" + sha + "/extensions/models/demo/a.ts",
      ),
      "// demo\n",
    );
    assert.equal(await b.restarts(), before + 1);
    const again = await b.run("hub", "sources", { archive, sha256: sha });
    assert(again.success, again.out.slice(-2000));
    assert.equal(steps(again.record).sources.changed, false);
    assert.equal(await b.restarts(), before + 1);
    const wrong = await b.run("hub", "sources", {
      archive,
      sha256: "0".repeat(64),
    });
    assert(!wrong.success);
    assert.match(wrong.out, /hub step sources failed: archive-digest/);
  },

  async "with no client the install waits for the device sign-in"(b) {
    const device = structuredClone(b.settings) as HubSettingsInput;
    device.layout = {
      ...device.layout,
      root: b.base + "/machine/swamp-hub-device",
      unit: "swamp-hub-device",
      proxyConfig: b.base + "/machine/etc/swamp-hub-device.cfg",
    };
    device.serve.port = 9092;
    delete device.serve.oauth.clientId;
    device.secrets = {};
    delete device.proxy;
    await b.define("hub-device", device);
    const ran = await b.run("hub-device", "install");
    assert(ran.success, ran.out.slice(-2000));
    assert.equal(ran.record?.signIn, "pending");
    const st = steps(ran.record);
    assert.equal(st.check.checkConfig, "skipped");
    assert.equal(st.check.federationRole, "hub");
    assert.equal(st.signin.signIn, "pending");
    assert.equal(st.ready, undefined);
    assert.deepEqual(ran.record?.secrets, []);
    const s = hubSettings.parse(device);
    const yaml = await Deno.readTextFile(
      s.layout.root + "/repo/.swamp/serve.yaml",
    );
    assert(!yaml.includes("oauth-client-id"));
    const unit = await Deno.readTextFile(
      s.layout.unitDir + "/swamp-hub-device.service",
    );
    assert(!/SWAMP_API_KEY_FILE|SWAMP_OAUTH_CLIENT_SECRET_FILE/.test(unit));
    assert(!ran.out.includes(DEVICE_CODE), "the sign-in code was printed");
    // The admin approves; the next install finds the serve ready.
    await Deno.writeTextFile(b.m.state + "/approved", "");
    const again = await b.run("hub-device", "install");
    assert(again.success, again.out.slice(-2000));
    assert.equal(again.record?.signIn, undefined);
    assert.equal(steps(again.record).signin.signIn, "done");
    assert.match(String(steps(again.record).ready.instanceId), /^dev-/);
    assert.equal(steps(again.record).activate.activate, "unchanged");
  },

  async "a client ID without its secret is refused"(b) {
    const half = structuredClone(b.settings) as HubSettingsInput;
    half.secrets = { clubApiKey: half.secrets!.clubApiKey };
    await b.define("hub-half", half);
    const ran = await b.run("hub-half", "inspect");
    assert(!ran.success);
  },

  async "a target whose jump differs from the fleet's route is refused"(b) {
    const other = structuredClone(b.settings) as HubSettingsInput;
    other.target.jump = { ...other.target.jump!, port: 1 };
    await b.define("hub-other-jump", other);
    const lines = (await b.log()).length;
    const ran = await b.run("hub-other-jump", "install");
    assert(!ran.success);
    assert.match(ran.out, /hub step verify failed: target/);
    assert.equal((await b.log()).length, lines, "nothing ran on the machine");
  },

  async "a jump host that presents another key is refused before login"(b) {
    const ran = await b.run("hub-wrong-jump", "inspect");
    assert(!ran.success);
    assert.match(ran.out, /hub step probe failed: command/);
  },

  async "settings with a login that is neither root nor the owner are refused"(
    b,
  ) {
    const bad = structuredClone(b.settings) as HubSettingsInput;
    bad.layout = { ...bad.layout, owner: "someone-else" };
    await b.define("hub-bad-user", bad);
    const ran = await b.run("hub-bad-user", "install");
    assert(!ran.success);
    assert.match(ran.out, /hub step settings failed: user/);
  },
};

async function check(names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const m = await machine(base);
  const target = await Sshd.start(base, {
    name: "target",
    config: ["SetEnv PATH=" + m.fakes + ":/usr/bin:/bin"],
  });
  const jump = await Sshd.start(base, {
    name: "jump",
    config: [
      "AllowTcpForwarding yes",
      "PermitOpen " + target.address + ":" + target.port,
      "DisableForwarding no",
    ],
  });
  try {
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles("provider/contract", [
      here("../../provider/contract/contract.ts"),
    ]);
    await repo.addFiles(
      "swamp/serve",
      ["state.ts", "remote.ts", "deliver.ts", "hub.ts", "hub_script.ts"].map(
        here,
      ),
    );
    const key = await target.authorize();
    await repo.putSecret(VAULT, "hub-key", key.privateKey);
    // The jump host's key is a file on the runner, as on a real controller.
    const jumpKey = await jump.authorize();
    const jumpIdentity = jump.dir + "/user_key_0";
    const other = await generateKey(base, "other_host_key");
    await Deno.remove(other.path);
    const secrets = { club: crypto.randomUUID(), oauth: crypto.randomUUID() };
    await repo.putSecret(VAULT, "club-api-key", secrets.club);
    await repo.putSecret(VAULT, "oauth-client-secret", secrets.oauth);
    const jumpSpec = {
      address: jump.address,
      port: jump.port,
      user: jump.user,
      hostKey: jump.hostKey,
      hostKeyFingerprint: jump.hostKeyFingerprint,
      identityFile: jumpIdentity,
    };
    assert.equal(jumpKey.privateKey, await Deno.readTextFile(jumpIdentity));
    const fleet = (name: string, j: typeof jumpSpec) =>
      repo.define("@swamp/ssh", name, {
        name,
        identityContentMode: "agent",
        transport: {
          kind: "ssh",
          user: target.user,
          port: target.port,
          identitiesOnly: true,
          identityContent: "${{ vault.get('" + VAULT + "', 'hub-key') }}",
          hostKeys: [target.hostKey],
          proxyCommand: jumpProxyCommand(j),
          controlMaster: { enabled: false },
        },
        hosts: [{ name: "hub", address: target.address }],
      });
    await fleet("hubs", jumpSpec);
    // The same jump, but pinning a key the jump host does not have.
    const wrongJump = {
      ...jumpSpec,
      hostKey: other.pair.publicKey,
      hostKeyFingerprint: other.pair.fingerprint,
    };
    await fleet("hubs-wrong-jump", wrongJump);
    const root = base + "/machine";
    for (const d of ["", "/bin", "/units", "/etc"]) await Deno.mkdir(root + d);
    const sshT = sshTarget.parse({
      address: target.address,
      port: target.port,
      user: target.user,
      hostKey: target.hostKey,
      hostKeyFingerprint: target.hostKeyFingerprint,
      key: { vault: VAULT, key: "hub-key" },
      fleet: "hubs",
      host: "hub",
      jump: jumpSpec,
    });
    const settings: HubSettingsInput = {
      target: sshT,
      release: m.release,
      layout: {
        root: root + "/swamp-hub",
        owner: target.user,
        binary: root + "/bin/swamp",
        unit: "swamp-hub",
        unitDir: root + "/units",
        proxyConfig: root + "/etc/swamp-hub.cfg",
      },
      serve: {
        port: 9091,
        federation: { role: "hub", name: "aster" },
        oauth: {
          clientId: "client-1",
          admins: ["ehazlett"],
          allowedUsers: ["ehazlett"],
        },
        trustedHosts: ["aster.example", "hub.underland.example"],
      },
      secrets: {
        clubApiKey: { vault: VAULT, key: "club-api-key" },
        oauthClientSecret: { vault: VAULT, key: "oauth-client-secret" },
      },
      proxy: { listen: "10.250.0.17", port: 9090, allow: ["10.250.0.18"] },
    };
    await repo.define("@ehazlett/swamp/serve-hub", "hub-wrong-jump", {
      ...settings,
      target: { ...sshT, fleet: "hubs-wrong-jump", jump: wrongJump },
    });

    const printed: string[] = [];
    const bench: Bench = {
      base,
      m,
      settings,
      secrets,
      define: (name, s) => repo.define("@ehazlett/swamp/serve-hub", name, s),
      async run(definition, method, inputs = {}) {
        const result = await new Deno.Command("swamp", {
          cwd: repo.dir,
          args: [
            "behavior",
            "run",
            definition,
            method,
            ...Object.entries(inputs).flatMap(([k, v]) => [
              "--input",
              k + "=" + v,
            ]),
            "--json",
          ],
          signal: AbortSignal.timeout(300000),
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        const out = new TextDecoder().decode(result.stdout);
        const err = new TextDecoder().decode(result.stderr);
        printed.push(out, err);
        let record = null;
        try {
          record = JSON.parse(out).dataArtifacts?.[0]?.attributes ?? null;
        } catch { /* a failed run prints its error */ }
        return { success: result.success, out: out + err, record };
      },
      log: async () =>
        (await Deno.readTextFile(m.log)).split("\n").filter(Boolean),
      restarts: async () =>
        Number(await Deno.readTextFile(m.state + "/restarts").catch(() => "0")),
      jumpLog: () => jump.log(),
    };

    const values = [...Object.values(secrets), DEVICE_CODE];
    const leaked = (text: string) => values.some((v) => text.includes(v));
    let failed = false;
    for (const name of names) {
      const started = performance.now();
      const line: Line = { name, ok: true, ms: 0 };
      try {
        await scenarios[name](bench);
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 3000);
      }
      line.ms = Math.round(performance.now() - started);
      if (leaked(JSON.stringify(line))) {
        line.ok = false;
        line.error = "a secret is in a failure";
      }
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
    // The scan: nothing swamp printed or left holds a secret or a key. The
    // machine's secrets directory and the sshds' key files are the exceptions.
    assert(!leaked(printed.join("\n")), "a secret is in swamp's output");
    let files = 0;
    for await (const path of walk(base)) {
      if (
        path.startsWith(target.dir + "/") || path.startsWith(jump.dir + "/")
      ) {
        continue;
      }
      if (path.startsWith(root + "/swamp-hub/secrets/")) continue;
      // The machine's fake journal holds the device sign-in code, as the
      // real journal does.
      if (path === m.fakes + "/journalctl") continue;
      files++;
      const content = new TextDecoder().decode(await Deno.readFile(path));
      assert(!leaked(content), "a secret is in " + path);
    }
    await repo.audit(base, [
      target.dir,
      jump.dir,
      root + "/swamp-hub/secrets",
    ]);
    console.log(JSON.stringify({ scan: true, files }));
    if (failed) Deno.exitCode = 1;
  } finally {
    await jump.stop();
    await target.stop();
  }
}

export const allNames = Object.keys(scenarios);

/** Run the check in a new sandbox and return its lines. */
export async function runHubChecks(names: string[]) {
  const run = await inSlot(here("check_hub_install.ts"), names);
  const lines = run.stdout.split("\n").filter((l) => l.startsWith("{")).map(
    (l) => JSON.parse(l) as Line | { scan: true; files: number },
  );
  return { lines, stderr: run.stderr, code: run.code };
}

if (import.meta.main) {
  assert(insideSandbox(), "run this through hub_test.ts");
  const names = Deno.args.length ? Deno.args : allNames;
  await check(names);
}
