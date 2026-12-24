/**
 * The live acceptance suite: the eight rows of live_acceptance.ts over the
 * cluster's live mode, in one harness sandbox (no network but its own
 * loopback), with the real Hub serve running `cluster-apply`, a real member
 * and the fake Nox API (live_fixture.ts).
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_live.ts <release archive> [<row> ...]
 *
 * (From outside the sandbox: `deno run ... check_live.ts [<row> ...]`.) With
 * `--debug` the Hub serve logs at debug level, and a failed run prints the
 * end of its log unless the log holds a secret.
 *
 * After every row, pass or fail, the secret audit reads everything the run
 * left and printed: every file under the sandbox (the Hub's repo with its
 * data, run history, reports, logs and vault store; the controller, serve and
 * provider journals; the members' repos and configs; the sshd's log; the fake
 * API's log; HOME) and the committed fixtures, for every secret of the run:
 * each join token the member received, the shared member sign-in (key and
 * sign-in token), the member's TLS key, its access token, the Hub's admin
 * token, every SSH private key and every value of every vault of the Hub.
 * Left out: the files a secret is delivered to on the member, the member's
 * binary and runtime cache, the test's TLS directory and admin token file,
 * the sandbox's cached sign-in, the sshd's key files and the test's capture
 * of the join tokens.
 *
 * It prints one JSON line per row and one audit line. live_acceptance_test.ts
 * runs it, the rows spread over shards (SWAMP_TEST_SHARDS), each with a Hub
 * of its own.
 */
import assert from "node:assert/strict";
import {
  insideSandbox,
  repoRoot,
  settled,
} from "../../provider/contract/ssh_harness.ts";
import { costs, runGroups, shard, shardCount } from "../test_plan.ts";
import { pinnedArchive } from "../serve/check_member.ts";
import { builds, release } from "../serve/state.ts";
import type { AuditReport } from "./acceptance.ts";
import { Audit, walk, WHOLE_KEY } from "./audit.ts";
import { offline } from "./check_acceptance.ts";
import {
  debug,
  json,
  LiveBench,
  LiveCase,
  printed,
  run,
} from "./live_fixture.ts";
import {
  liveAcceptance,
  type LiveBed,
  type LiveProposal,
} from "./live_acceptance.ts";
import { type Observation, observation } from "./state.ts";

const WORKFLOW = "@ehazlett/swamp/cluster-apply";
export const livePrefix = "live: ";
export const liveNames = Object.keys(liveAcceptance).map((n) => livePrefix + n);

export interface LiveLine {
  name: string;
  ok: boolean;
  ms: number;
  audit?: AuditReport;
  error?: string;
  /** What the row's applies recorded, without secrets: the evidence. */
  evidence?: Record<string, unknown>[];
}
export interface LiveSummary {
  audit: true;
  rig: "live";
  /** The rows this sandbox ran. */
  names: string[];
  interfaces: string[];
  files: number;
  fixtures: number;
  secrets: string[];
  planted: number;
}

const latin1 = new TextDecoder("latin1");

async function check(archive: string, next: string, names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  const interfaces = await offline();
  const bench = await LiveBench.open(base, archive, next);
  const audit = new Audit();
  const cases: Record<string, LiveCase> = {};
  try {
    // Every row's cluster and provider before the Hub starts: a serve loads
    // its definitions at start, and holds the repo's writer lease after.
    for (const name of names) {
      cases[name] = await LiveCase.open(
        bench,
        liveAcceptance[name.slice(livePrefix.length)].workers,
      );
    }
    for (const [name, value] of Object.entries(bench.secrets)) {
      audit.add(name, value);
    }
    audit.add(
      "sshd host key",
      await Deno.readTextFile(bench.sshd.dir + "/host_key"),
    );
    await bench.startHub();

    /** By key, and by value: a rotation puts another one there. */
    const vaulted = new Map<string, string[]>();
    const vaultSecrets = async () => {
      const listed = await run("swamp", ["vault", "list", "--json"], {
        cwd: bench.repo.dir,
        keep: false,
      });
      const vaults: string[] = json(listed.out).results.map((
        v: { name: string },
      ) => v.name);
      assert(vaults.includes("joins") && vaults.includes("default"));
      for (const vault of vaults) {
        const keys = await run("swamp", [
          "vault",
          "list-keys",
          vault,
          "--json",
        ], { cwd: bench.repo.dir, keep: false });
        for (const key of json(keys.out).secretKeys as string[]) {
          const read = await run("swamp", [
            "vault",
            "read-secret",
            vault,
            key,
            "--force",
            "--json",
          ], { cwd: bench.repo.dir, keep: false });
          assert(read.success, "a vault secret could not be read: " + key);
          const { value } = json(read.out);
          const seen = vaulted.get(vault + "/" + key) ?? [];
          if (seen.includes(value)) continue;
          seen.push(value);
          vaulted.set(vault + "/" + key, seen);
          audit.add(
            "vault " + vault + "/" + key +
              (seen.length > 1 ? " " + seen.length : ""),
            value,
          );
        }
      }
    };
    /** What each member received, read from the test's own captures. */
    const known = new Set<string>();
    let joins = 0;
    const memberSecrets = async () => {
      for (const c of Object.values(cases)) {
        for (const token of await c.joinTokens()) {
          if (known.has(token)) continue;
          known.add(token);
          audit.add("join token " + ++joins, token);
        }
        const access = (await Deno.readTextFile(c.memberRoot + "/access")
          .catch(() => "")).trim();
        if (access && !known.has(access)) {
          known.add(access);
          audit.add(c.member + " access", access);
        }
        // The member serve's admin token, and every worker's enrollment and
        // server token, as delivered.
        const admin = (await Deno.readTextFile(c.memberRoot + "/admin")
          .catch(() => "")).trim();
        if (admin && !known.has(admin)) {
          known.add(admin);
          audit.add(c.member + " admin", admin);
        }
        for (const [address, dir] of Object.entries(c.machineDirs)) {
          for (const t of ["token", "server-token"]) {
            const value = (await Deno.readTextFile(dir + "/root/secrets/" + t)
              .catch(() => "")).trim();
            if (value && !known.has(value)) {
              known.add(value);
              audit.add("worker " + address + " " + t, value);
            }
          }
        }
      }
    };
    const fixtures = ["extensions/models/provider", "extensions/models/swamp"]
      .map((dir) => repoRoot() + dir);
    // The member's own, and what an open rotation replaced of them.
    const own =
      /\/members\/case-\d+\/root\/(\.previous\/)?(club|signin|key|cert|ca|access|join|admin)$/;
    const kept = (path: string) =>
      own.test(path) ||
      /\/members\/case-\d+\/(captured-join)$/.test(path) ||
      /\/members\/case-\d+\/root\/(swamp|swamp\.new|swamp\.old|release\.\d|release\.tar\.gz)$/
        .test(path) ||
      /\/members\/case-\d+\/root\/home\//.test(path) ||
      /\/controller\/release(-[0-9a-z.-]+)?\.tar\.gz$/.test(path) ||
      path.startsWith(bench.tls + "/") || path === bench.adminFile ||
      path.startsWith(bench.signinConfig + "/") ||
      // A worker machine: its token files, its binary and runtime cache
      // (its cached sign-in among them), its host key.
      /\/machines\/[0-9.]+\/root\/secrets\/(token|server-token)$/.test(path) ||
      // The member's CA, as its workers have it: in the vault, not a secret.
      /\/machines\/[0-9.]+\/root\/ca\.pem$/.test(path) ||
      /\/machines\/[0-9.]+\/(bin\/|root\/home\/|root\/cache\/)/.test(path) ||
      /\/machine-[0-9.]+\/host_key$/.test(path) ||
      /^(host_key|user_key_\d+)$/.test(
        path.startsWith(bench.sshd.dir + "/")
          ? path.slice(bench.sshd.dir.length + 1)
          : "",
      );
    const scan = async (vault = true): Promise<AuditReport> => {
      if (vault) await vaultSecrets();
      await memberSecrets();
      const all = printed.join("\n");
      audit.check(all, "what swamp printed");
      assert(!WHOLE_KEY.test(all), "a private key is in what swamp printed");
      let files = 0;
      let fixed = 0;
      // The Hub and the members run on.
      await settled(async () => {
        files = fixed = 0;
        for (const root of [base, ...fixtures]) {
          for await (const path of walk(root)) {
            if (kept(path)) continue;
            const content = latin1.decode(await Deno.readFile(path));
            audit.check(content, path);
            assert(!WHOLE_KEY.test(content), "a private key is in " + path);
            if (root === base) files++;
            else fixed++;
          }
        }
      });
      return {
        files,
        fixtures: fixed,
        secrets: audit.names,
        printed: all.length,
      };
    };
    const planted = async (c: LiveCase) => {
      const forms: Record<string, (v: string) => string> = {
        "as it is": (v) => v,
        "base64": (v) => btoa(v),
        "base64 inside a larger block": (v) => btoa("x" + v + "yz"),
        "base64 at the third offset": (v) => btoa("xy" + v),
        "base64url": (v) =>
          btoa("xy" + v).replaceAll("+", "-").replaceAll("/", "_"),
        "JSON": (v) => JSON.stringify({ stdout: v }),
      };
      const places = [
        bench.repo.dir + "/.swamp/planted-data.json",
        c.root + "/planted-journal.json",
        c.dir + "/planted-provider.log",
        c.memberRoot + "/repo/.swamp/planted-member.json",
        Deno.env.get("HOME")! + "/planted-home",
      ];
      const values: Record<string, string> = {
        "join token 1": (await c.joinTokens())[0],
        club: bench.secrets.club,
        signin: bench.secrets.signin,
        key: bench.secrets.key,
        "hub admin token": bench.secrets["hub admin token"],
      };
      let found = 0;
      let turn = 0;
      for (const [secret, value] of Object.entries(values)) {
        assert(value, "no value for " + secret);
        for (const [form, encode] of Object.entries(forms)) {
          const place = places[turn++ % places.length];
          await Deno.writeTextFile(place, "before " + encode(value) + " after");
          try {
            const error = await scan(false).then(() => null, (e: Error) => e);
            assert(
              error && /^secret audit: /.test(error.message),
              "the scan missed " + secret + " " + form + " in " + place,
            );
            assert(!audit.find(error.message), "the scan printed a secret");
            found++;
          } finally {
            await Deno.remove(place);
          }
        }
      }
      await scan();
      return found;
    };

    const hub = (args: string[]) => bench.hub(args, "any");
    let plantedCount = 0;
    let last: AuditReport | undefined;
    let failed = false;
    for (const name of names) {
      const c = cases[name];
      const scenario = liveAcceptance[name.slice(livePrefix.length)];
      const line: LiveLine = { name, ok: true, ms: 0, evidence: [] };
      const started = performance.now();
      const applyArgs = (fingerprint?: string) => [
        "workflow",
        "run",
        WORKFLOW,
        "--input",
        "cluster=" + c.cluster,
        ...fingerprint ? ["--input", "fingerprint=" + fingerprint] : [],
      ];
      try {
        await c.begin();
        await bench.relay.up();
        /** One run of a cluster workflow: the first of these steps' output. */
        const step = async (
          workflow: string,
          inputs: Record<string, string>,
          ...steps: string[]
        ) => {
          const r = await hub([
            "workflow",
            "run",
            "@ehazlett/swamp/cluster-" + workflow,
            ...Object.entries({ cluster: c.cluster, ...inputs }).flatMap((
              [k, v],
            ) => ["--input", k + "=" + v]),
          ]);
          const id = json(r.out)?.id;
          assert(id, r.out.slice(-2000) + r.err.slice(-2000));
          const history = json(
            (await bench.hub(["workflow", "history", "get", id])).out,
          );
          const all = history.jobs[0].steps as {
            name: string;
            outputs?: Record<string, unknown>;
          }[];
          for (const name of steps) {
            const out = all.find((s) => s.name === name)?.outputs;
            if (!out) continue;
            line.evidence!.push({ workflow, passed: r.success, ...out });
            // deno-lint-ignore no-explicit-any
            return { passed: r.success, ...out } as any;
          }
          throw new Error("no output: " + JSON.stringify(history).slice(-3000));
        };
        const bed: LiveBed = {
          c,
          async plan() {
            const r = await bench.hub(["behavior", "run", c.cluster, "plan"]);
            return json(r.out).dataArtifacts[0].attributes as LiveProposal;
          },
          async proposals() {
            const r = await run("swamp", [
              "data",
              "query",
              'model("' + c.cluster + '") && specName == "plan"',
              "--select",
              "content",
              "--json",
            ], { cwd: bench.repo.dir });
            return json(r.out).results as LiveProposal[];
          },
          async apply(fingerprint) {
            const r = await hub(applyArgs(fingerprint));
            const result = json(r.out);
            assert(
              result?.id,
              "the workflow run printed no result:\n" +
                r.out.slice(-2000) + r.err.slice(-2000),
            );
            const history = json(
              (await bench.hub(["workflow", "history", "get", result.id]))
                .out,
            );
            const final = history.jobs[0].steps.find((s: { name: string }) =>
              s.name === "finalize"
            );
            assert(
              final?.outputs,
              "no finalize outputs: " +
                JSON.stringify(history).slice(0, 3000),
            );
            const o = observation.parse(final.outputs);
            equalRun(o, result.id);
            line.evidence!.push(evidence(o));
            return o as Observation;
          },
          backup: () => step("backup", {}, "backup"),
          destroy: (fingerprint) =>
            step("destroy", { fingerprint }, "finish", "backup", "destroy"),
          restore: (backup, newMachine = false) =>
            step(
              "restore",
              { backup, newMachine: String(newMachine) },
              "finish",
              "start",
            ),
          upgrade: (fingerprint, back = false) =>
            step(
              "upgrade",
              { fingerprint, back: String(back) },
              "finish",
              "start",
            ),
          rotate: (fingerprint, kinds = []) =>
            step(
              "rotate",
              { fingerprint, "kinds:json": JSON.stringify(kinds) },
              "finish",
              "start",
            ),
          drift: () => step("inspect", {}, "report"),
          repair: (fingerprint) => step("repair", { fingerprint }, "finalize"),
          async method(name, method, input = {}) {
            const r = await bench.hub([
              "behavior",
              "run",
              name,
              method,
              ...Object.entries(input).flatMap(([k, v]) => [
                "--input",
                k + ":json=" + JSON.stringify(v),
              ]),
            ]);
            return json(r.out).dataArtifacts[0].attributes;
          },
          async interrupt() {
            await Deno.writeTextFile(c.memberDir + "/stall", "start");
            const child = new Deno.Command("swamp", {
              cwd: base,
              args: [
                ...applyArgs(),
                "--server",
                "https://localhost:18471",
                "--ca-cert",
                bench.tls + "/ca.pem",
                "--token-file",
                bench.adminFile,
                "--json",
              ],
              stdin: "null",
              stdout: "piped",
              stderr: "piped",
            }).spawn();
            const output = child.output();
            for (let i = 0;; i++) {
              try {
                await Deno.stat(c.memberDir + "/stalled");
                break;
              } catch {
                assert(i < 3000, "the member never reached its start");
                await new Promise((r) => setTimeout(r, 200));
              }
            }
            // The Hub dies with the run in it, as a crash would end both.
            await bench.stopHub(true);
            const result = await output;
            printed.push(
              new TextDecoder().decode(result.stdout),
              new TextDecoder().decode(result.stderr),
            );
            await new Deno.Command("pkill", { args: ["-x", "sleep"] }).output();
            await Deno.remove(c.memberDir + "/stalled");
            await bench.startHub();
          },
          logins: async () => (await bench.sshd.accepted()).length,
          async hubDown(down) {
            if (down) bench.relay.down();
            else await bench.relay.up();
          },
          hubDownAfter(logins) {
            bench.relay.downWhen(async () =>
              (await bench.sshd.accepted()).length > logins
            );
          },
          audit: () => scan(),
          async planted() {
            plantedCount = await planted(c);
            return plantedCount;
          },
        };
        await scenario.run(bed);
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 6000);
        // What the Hub's run said, for the failure.
        const report = await hub([
          "report",
          "get",
          "@swamp/workflow-summary",
          "--workflow",
          WORKFLOW,
        ]).catch(() => null);
        if (report) line.error += "\n" + report.out.slice(-3000);
        if (Object.keys(c.machineDirs).length) {
          line.error += "\n" + await c.diagnose().catch((e) => String(e));
        }
      }
      bench.relay.stop();
      await bench.relay.up().catch(() => {});
      try {
        // What an operator reads about the runs is output too.
        await hub([
          "report",
          "get",
          "@swamp/method-summary",
          "--model",
          c.cluster,
        ]);
        await c.rig.flush();
        last = line.audit = await scan();
      } catch (error) {
        line.ok = false;
        const message = String((error as Error).message ?? error).slice(0, 500);
        line.error = line.error ? message + "\n" + line.error : message;
      }
      await c.end().catch(() => {});
      line.ms = Math.round(performance.now() - started);
      if (audit.find(JSON.stringify(line))) {
        line.ok = false;
        line.error = "a secret is in a failure";
        delete line.audit;
      }
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
    if (last) {
      const summary: LiveSummary = {
        audit: true,
        rig: "live",
        names,
        interfaces,
        files: last.files,
        fixtures: last.fixtures,
        secrets: last.secrets,
        planted: plantedCount,
      };
      console.log(JSON.stringify(summary));
    }
    if (failed) {
      if (debug.hub) {
        // The Hub's log, for a run with --debug.
        const log = await Deno.readTextFile(base + "/hub.log").catch(() => "");
        console.error(
          audit.find(log)
            ? "(the Hub's log holds a secret)"
            : log.slice(-200000),
        );
      }
      Deno.exit(1);
    }
  } finally {
    await bench.close();
  }
}

function equalRun(o: Observation, id: string) {
  assert.equal(o.applyRunId, id);
}
/** An apply's record, as evidence: IDs, version and checks, no secret. */
function evidence(o: Observation) {
  const {
    status,
    reason,
    simulated,
    synthetic,
    resolvedVersion,
    providerId,
    providerBinding,
    machineId,
    operationId,
    memberId,
    instanceId,
    smokeRunId,
    guest,
    serve,
    enrollment,
    visibility,
    smoke,
    placement,
  } = o;
  return {
    status,
    reason,
    simulated,
    synthetic,
    resolvedVersion,
    providerId,
    providerBinding,
    machineId,
    operationId,
    memberId,
    instanceId,
    smokeRunId,
    checks: { guest, serve, enrollment, visibility, smoke, placement },
  };
}

/**
 * Run the live rows, spread over shards (SWAMP_TEST_SHARDS), each a sandbox
 * with a Hub of its own, side by side. One line per row, one audit line per
 * sandbox.
 */
export async function runLive(names: string[]) {
  const archive = await pinnedArchive();
  const next = await pinnedArchive(builds[1].version);
  const groups = shard(names, shardCount(), costs.live);
  return await runGroups<LiveLine | LiveSummary>(
    new URL(import.meta.url),
    groups.map((group) => [archive, next, ...group]),
    costs.live,
  );
}

if (import.meta.main) {
  if (insideSandbox()) {
    const [archive, next, ...given] = Deno.args;
    debug.hub = given.includes("--debug");
    const rest = given.filter((a) => a !== "--debug");
    const names = rest.length ? rest : liveNames;
    for (const n of names) assert(liveNames.includes(n), "unknown: " + n);
    assert.equal(release.version.length > 0, true);
    await check(archive, next, names);
  } else {
    const names = Deno.args.length ? Deno.args : liveNames;
    const result = await runLive(names);
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.slice(-8000));
      Deno.exit(1);
    }
  }
}
