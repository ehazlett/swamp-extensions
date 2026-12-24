/**
 * The offline serve check. Inside the harness sandbox it starts an sshd,
 * makes a scratch swamp repo with the pinned `@swamp/ssh` and this package,
 * and runs the scenarios of scenarios.ts and deliver_scenarios.ts. Every
 * command they cause goes through `@swamp/ssh` to the sshd, inside swamp
 * (relay.ts). Every secret goes through deliver.ts, which runs `ssh` itself.
 * After each delivery scenario and at the end it reads every file the runs
 * left and every line swamp printed for the secret sentinels and for private
 * keys.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-run check_serve.ts [scenario name ...]
 *
 * It prints one JSON line per scenario. simulation_test.ts runs it.
 */
import assert from "node:assert/strict";
import { sshTarget } from "../../provider/contract/contract.ts";
import {
  generateKey,
  insideSandbox,
  Repo,
  Sshd,
} from "../../provider/contract/ssh_harness.ts";
import { costs, runGroups, shard, shardCount } from "../test_plan.ts";
import { deliveries, type DeliveryBench } from "./deliver_scenarios.ts";
import type { Bench } from "./lab.ts";
import { Relay } from "./relay.ts";
import { scenarios } from "./scenarios.ts";
import { bytes, digest } from "./state.ts";

const here = (file: string) => new URL(file, import.meta.url);
const VAULT = "default";
const sentinels = [
  "join",
  "club",
  "signin",
  "access",
  "cert",
  "ca",
  "key",
  // The delivery scenarios' own.
  "vaulted",
  "hubtoken",
  "workertoken",
  "direct",
  "old",
];

/** Every scenario: serve's bootstrap, then the deliveries. */
export const allNames = [...Object.keys(scenarios), ...Object.keys(deliveries)];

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

async function check(names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const sshd = await Sshd.start(base);
  try {
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles("provider/contract", [
      here("../../provider/contract/contract.ts"),
      here("../../provider/contract/ssh_session.ts"),
    ]);
    await repo.addFiles(
      "swamp/serve",
      [
        "state.ts",
        "remote.ts",
        "deliver.ts",
        "install.ts",
        "federation.ts",
        "member_helper.ts",
        "member_helper_previous.ts",
        "publish.ts",
        "runtime.ts",
        "backup.ts",
        "seal.ts",
        "repair.ts",
        "upgrade.ts",
        "exchange.ts",
        "serve.ts",
        "measure.ts",
        "lab.ts",
        "lab_behavior.ts",
        "relay.ts",
      ].map(here),
    );
    const key = await sshd.authorize();
    await repo.putSecret(VAULT, "member-key", key.privateKey);
    // A second key that may log in: the member a worker token comes from.
    const sourceKey = await sshd.authorize();
    await repo.putSecret(VAULT, "source-key", sourceKey.privateKey);
    // A key the sshd does not accept.
    const stranger = await generateKey(sshd.dir, "stranger_key");
    const other = await generateKey(base, "other_host_key");
    await Deno.remove(other.path);
    // One machine, three fleets: the provider's (the host key pinned), one
    // that pins another key, and one that pins none.
    const transport = {
      kind: "ssh",
      user: sshd.user,
      port: sshd.port,
      identitiesOnly: true,
      identityContent: "${{ vault.get('" + VAULT + "', 'member-key') }}",
    };
    const fleets: Record<string, Record<string, unknown>> = {
      members: { hostKeys: [sshd.hostKey] },
      "wrong-key": {
        hostKeys: [other.pair.publicKey],
        controlMaster: { enabled: false },
      },
      unpinned: {
        hostKeyPolicy: "accept-new",
        controlMaster: { enabled: false },
      },
    };
    for (const [name, change] of Object.entries(fleets)) {
      await repo.define("@swamp/ssh", name, {
        name,
        identityContentMode: "agent",
        transport: { ...transport, ...change },
        hosts: [{ name: "member", address: sshd.address }],
      });
    }
    const target = sshTarget.parse({
      address: sshd.address,
      port: sshd.port,
      user: sshd.user,
      hostKey: sshd.hostKey,
      hostKeyFingerprint: sshd.hostKeyFingerprint,
      key: { vault: VAULT, key: "member-key" },
      fleet: "members",
      host: "member",
    });
    // Two definitions, so that a composed run does not wait for the lock a
    // relay run holds.
    for (const name of ["lab", "lab-compose"]) {
      await repo.swamp(["behavior", "create", "@test/serve-lab", name]);
    }
    // The registered serve behavior, with no runtime: deliverSecret needs none.
    await repo.swamp(["behavior", "create", "@ehazlett/swamp/serve", "serve"]);
    // The sentinels reach the tests in a file, never as an argument: swamp
    // keeps the arguments of a run.
    const secrets = Object.fromEntries(
      sentinels.map((name) => [name, crypto.randomUUID()]),
    );
    const secretsFile = base + "/sentinels.json";
    await Deno.writeTextFile(secretsFile, JSON.stringify(secrets), {
      mode: 0o600,
    });
    // Not putSecret: its audit would find this value in the file it is
    // delivered to. The scan below looks for it everywhere else.
    await repo.swamp(["vault", "put", VAULT, "vaulted"], {
      stdin: secrets.vaulted,
    });
    const leaked = (text: string) =>
      Object.values(secrets).some((value) => text.includes(value));
    const keyFile = sshd.dir + "/user_key_0";
    assert.equal(await Deno.readTextFile(keyFile), key.privateKey);

    const printed: string[] = [];
    const swamp = async (
      definition: string,
      method: string,
      input: object,
    ) => {
      const result = await new Deno.Command("swamp", {
        cwd: repo.dir,
        args: [
          "behavior",
          "run",
          definition,
          method,
          ...Object.entries(input).flatMap(([k, v]) => [
            "--input",
            k + ":json=" + JSON.stringify(v),
          ]),
          "--json",
        ],
        signal: AbortSignal.timeout(600000),
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const out = new TextDecoder().decode(result.stdout);
      printed.push(out, new TextDecoder().decode(result.stderr));
      return { success: result.success, out };
    };
    const relay = new Relay(
      base,
      async (url) => (await swamp("lab", "relay", { url })).out,
    );
    const settings = {
      target,
      wrongKeyFleet: "wrong-key",
      unpinnedFleet: "unpinned",
      base,
      keyFile,
      secretsFile,
      deno: Deno.execPath(),
      fixture: here("member_fixture.ts").pathname,
    };
    const bench: Bench = {
      ...settings,
      remote: relay.remote,
      reserve: (calls) => relay.reserve(calls),
      async compose() {
        const run = await swamp("lab-compose", "compose", settings);
        assert(run.success, "the composed run failed: " + run.out.slice(-2000));
        return JSON.parse(run.out).dataArtifacts[0].attributes;
      },
    };

    const delivery: DeliveryBench = {
      base,
      owner: sshd.user,
      target,
      sourceTarget: { ...target, key: { vault: VAULT, key: "source-key" } },
      otherHostKey: other.pair,
      keyFile,
      strangerKeyFile: stranger.path,
      vault: VAULT,
      secrets,
      fingerprints: { target: key.fingerprint, source: sourceKey.fingerprint },
      accepted: () => sshd.accepted(),
      async run(input) {
        const ran = await swamp("serve", "deliverSecret", input);
        const name = target.host + "-" +
          (await digest(bytes(String(input.path)))).slice(0, 16);
        const found = await repo.swamp([
          "data",
          "query",
          'model("serve") && name == "' + name + '"',
          "--select",
          "content",
        ]).catch(() => null);
        return { ...ran, record: found?.results?.[0] ?? null };
      },
    };

    // Nothing the runs left holds a secret: swamp's data, logs and reports
    // (with every command @swamp/ssh recorded and every delivery record),
    // what swamp printed, the journals, and what the test members keep
    // outside their private directories. Nor a private key: the audit.
    const repoFiles = new Set<string>();
    const scan = async () => {
      assert(!leaked(printed.join("\n")), "a secret is in swamp's output");
      let files = 0;
      for await (const path of walk(base)) {
        if (path === secretsFile || path.startsWith(sshd.dir + "/")) continue;
        if (/\/members\/[^/]+\/root\//.test(path)) continue;
        files++;
        if (path.startsWith(repo.dir + "/.swamp/")) repoFiles.add(path);
        const content = new TextDecoder().decode(await Deno.readFile(path));
        assert(!leaked(content), "a secret is in " + path);
      }
      await repo.audit(base, [sshd.dir]);
      return files;
    };

    let failed = false;
    for (const name of names) {
      const started = performance.now();
      const line: Line = { name, ok: true, ms: 0 };
      try {
        if (deliveries[name]) {
          await deliveries[name](delivery);
          // After every delivery scenario, not only at the end.
          await scan();
        } else await scenarios[name](bench);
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
    await relay.stop();
    const files = await scan();
    // The scan read what @swamp/ssh recorded, and does find a secret.
    assert(repoFiles.size > 20 && files > 50, "the scan read the repo");
    const leak = repo.dir + "/.swamp/leak";
    await Deno.writeTextFile(leak, "x" + secrets.join + "x");
    assert(leaked(await Deno.readTextFile(leak)));
    await Deno.remove(leak);
    // Whether the harness sshd was used: some scenarios need no login, and
    // a sandbox may hold only those. The test wants one that has.
    const logins = (await sshd.accepted()).length;
    console.log(
      JSON.stringify({
        scan: true,
        logins,
        files,
        sshCalls: relay.calls,
        relayRuns: relay.runs,
      }),
    );
    if (failed) Deno.exit(1);
  } finally {
    await sshd.stop();
  }
}

/**
 * Run the scenarios, spread over shards (SWAMP_TEST_SHARDS), each a sandbox
 * of its own, side by side. One line per scenario, one scan line per
 * sandbox.
 */
export function runScenarios(names: string[]) {
  return runGroups<Line | { scan: true; logins: number }>(
    here(import.meta.url),
    shard(names, shardCount(), costs.serve),
    costs.serve,
  );
}

if (import.meta.main) {
  const names = Deno.args.length ? Deno.args : allNames;
  for (const name of names) assert(allNames.includes(name), "unknown: " + name);
  if (insideSandbox()) await check(names);
  else {
    const result = await runScenarios(names);
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.trim());
      Deno.exit(1);
    }
  }
}
