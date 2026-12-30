/**
 * The environment acceptance: `aster-environment-apply` on three clusters, a
 * serve and two workers each, so nine machines, over one provider behavior,
 * one SSH fleet and one worker behavior. Offline, in the cluster package's
 * sandbox and bench (`Fixture.openShared`), through the swamp CLI and the
 * shipped workflows. What the environment's records say of a machine is
 * always held to the provider's own backend.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_environment.ts [<row> ...]
 *
 * Every row has a sandbox of its own, and ends with the cluster acceptance's
 * secret audit (../swamp/cluster/secret_scan.ts): every file the row left and
 * everything swamp printed. environment_acceptance_test.ts runs the rows.
 */
import assert from "node:assert/strict";
import { insideSandbox } from "../provider/contract/ssh_harness.ts";
import { costs, runGroups } from "../swamp/test_plan.ts";
import { ownResults, writes } from "../swamp/cluster/acceptance.ts";
import { generateTlsKey } from "../swamp/cluster/audit.ts";
import { offline } from "../swamp/cluster/check_acceptance.ts";
import { Fixture, openBench } from "../swamp/cluster/fixture.ts";
import type { ProviderRig, RigKind } from "../swamp/cluster/rigs.ts";
import { secretScan } from "../swamp/cluster/secret_scan.ts";
import {
  load,
  type Observation,
  releaseReconciled,
} from "../swamp/cluster/state.ts";
import {
  type Cli,
  installAster,
  latest,
  propose,
  repoCli,
  REVISIONS,
  workflow,
} from "./check_revisions.ts";
import type { EnvironmentPlan, EnvironmentRun } from "./environment.ts";
import type { RunRecord } from "./revision.ts";

const equal: typeof assert.equal = assert.equal;
const ENVIRONMENT = "sandbox";
const CLUSTERS = ["alpha", "beta", "gamma"];
const POOL = { name: "build", replicas: 2, labels: { role: "build" } };
const WORKERS = ["build-0", "build-1"];
const MACHINES = 9;

type Outcome = EnvironmentRun["clusters"][number];
type Row = (bed: Bed) => Promise<void>;

/** One environment apply: its workflow run and its record. */
interface Applied {
  id: string;
  status: string;
  record: EnvironmentRun;
  /** A cluster's row, by its name in the spec. */
  of(name: string): Outcome;
}

export interface RowLine {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
  /** Files the secret audit read, and the characters swamp printed. */
  audit?: { files: number; printed: number; secrets: number };
}

/** The three clusters, with what a row does to them and reads of them. */
class Bed {
  readonly rig: ProviderRig;
  constructor(
    readonly cli: Cli,
    readonly repoDir: string,
    readonly printed: string[],
    /** By name, in the order of CLUSTERS. */
    readonly clusters: Record<string, Fixture>,
  ) {
    this.rig = clusters[CLUSTERS[0]].rig;
  }

  behavior(name: string) {
    return "cluster-" + this.clusters[name].n;
  }

  spec(name: string) {
    return {
      environment: ENVIRONMENT,
      name,
      topology: "distributed",
      provider: this.rig.behavior,
      serve: { ...this.rig.serve },
      workerPools: [{ ...POOL, sizeClass: this.rig.poolClass.name }],
    };
  }

  async propose(name: string, change: Record<string, unknown> = {}) {
    await propose(
      { ...this.cli, cluster: this.behavior(name) },
      { ...this.spec(name), ...change },
    );
  }

  /** The reviewed plan of the whole environment. */
  async plan() {
    const run = await workflow(this.cli, "aster-environment-plan", {
      environment: ENVIRONMENT,
    });
    const plan = await latest(
      this.cli,
      REVISIONS,
      `environment-plan-${ENVIRONMENT}-${run.id}`,
    ) as EnvironmentPlan | null;
    equal(plan?.status, "planned", JSON.stringify(plan));
    equal(run.status, "succeeded");
    return plan!;
  }

  async apply(fingerprint = ""): Promise<Applied> {
    const run = await workflow(this.cli, "aster-environment-apply", {
      environment: ENVIRONMENT,
      ...fingerprint ? { fingerprint } : {},
    });
    const record = await latest(
      this.cli,
      REVISIONS,
      `environment-run-${ENVIRONMENT}-${run.id}`,
    ) as EnvironmentRun | null;
    assert(record, "no environment run record of " + run.id);
    // Settled, with one row per cluster, and the workflow says the same.
    assert(record.finishedAt);
    assert.deepEqual(
      record.clusters.map((c) => c.cluster),
      CLUSTERS.map((name) => this.behavior(name)).toSorted(),
    );
    const verified = record.clusters.filter((c) => c.status === "verified");
    equal(
      record.status,
      verified.length === CLUSTERS.length
        ? "verified"
        : verified.length
        ? "partial"
        : "failed",
      JSON.stringify(record),
    );
    equal(run.status, record.status === "verified" ? "succeeded" : "failed");
    return {
      ...run,
      record,
      of: (name) =>
        record.clusters.find((c) => c.cluster === this.behavior(name))!,
    };
  }

  /** Every machine of a run: its cluster, name, outcome and provider IDs. */
  machines(run: Applied) {
    const all = CLUSTERS.flatMap((cluster) => {
      const { machines } = run.of(cluster);
      assert.deepEqual(machines.map((m) => m.name), ["serve", ...WORKERS]);
      return machines.map((m) => ({ cluster, ...m }));
    });
    equal(all.length, MACHINES);
    return all;
  }

  /** The provider's own ID of every machine it holds, by machine name. */
  async held(run: Applied) {
    const ids: Record<string, string> = {};
    for (const m of this.machines(run)) {
      const id = await this.rig.owned(m.vmName);
      if (id) ids[m.vmName] = id;
    }
    equal(new Set(Object.values(ids)).size, Object.keys(ids).length);
    return ids;
  }

  /** All three verified: by the record, and by what each one has. */
  async verified(run: Applied, names = CLUSTERS) {
    for (const name of names) {
      const c = run.of(name);
      equal(c.status, "verified", name + ": " + c.phase + " " + c.reason);
      equal(c.simulated, true);
    }
    const last = await Promise.all(
      names.map((name) =>
        latest(
          this.cli,
          this.behavior(name),
          "finalize-" + run.of(name).runId,
        )
      ),
    ) as unknown as Observation[];
    await ownResults(
      last,
      names.map((name) => ({ f: this.clusters[name] })),
      WORKERS,
    );
  }

  /**
   * What a cluster has: its journal but for the last attempt, everything
   * done on its member, and its workers.
   */
  async has(name: string) {
    const f = this.clusters[name];
    const { attempt: _, challenge: __, ...journal } = await load(f.root);
    return {
      journal,
      member: await writes(f),
      workers: await Promise.all(WORKERS.map((w) => f.workerState(w))),
      machines: await Promise.all(
        [f.vmName, ...f.workerMachines.keys()].map((n) => this.rig.owned(n)),
      ),
    };
  }

  /** Until no cluster's journal or member has changed for ten seconds. */
  async quiet() {
    const read = (path: string) => Deno.readTextFile(path).catch(() => "");
    let was = "";
    for (let still = 0; still < 10; still++) {
      const now = JSON.stringify(
        await Promise.all(
          Object.values(this.clusters).flatMap((f) => [
            read(f.root + "/controller.json"),
            read(f.memberDir + "/ops.log"),
          ]),
        ),
      );
      if (now !== was) still = -1;
      was = now;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /**
   * Start an apply and, once `when` resolves, kill its swamp process, or
   * cancel the run and let swamp stop it.
   */
  async cut(when: Promise<void>, how: "kill" | "cancel") {
    const child = new Deno.Command("swamp", {
      cwd: this.repoDir,
      args: [
        "workflow",
        "run",
        "@ehazlett/aster/aster-environment-apply",
        "--input",
        "environment=" + ENVIRONMENT,
        "--json",
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const output = child.output();
    const ended = await Promise.race([
      when.then(() => null),
      output,
    ]);
    if (!ended) {
      if (how === "kill") await this.quiet();
      child.kill(how === "kill" ? "SIGKILL" : "SIGINT");
    }
    const { stdout, stderr, success } = await output;
    const text = new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr);
    this.printed.push(text);
    assert(
      !ended && !success,
      "the apply ended by itself: " + text.slice(-3000),
    );
  }
}

/** Nothing is made but what `before` has. */
const nothingMade = async (bed: Bed, before: string[]) =>
  assert.deepEqual(await bed.rig.creates(), before);

/**
 * The retry after a stop with five creates: those five machines, and four new.
 * Nine creates in all for nine machines, the five among them: none was made
 * again. `kept` has the IDs of those the provider had finished: a cluster asks
 * for its machines side by side, so a run may stop before it hears of any. A
 * machine whose create was sent by that run is recorded as reused, with no ID
 * from before; `resumed` is a sixth such create, that never arrived.
 */
async function fourMore(
  bed: Bed,
  retry: Applied,
  kept: Record<string, string>,
  creates: string[],
  resumed = 0,
) {
  equal(creates.length, 5);
  await bed.verified(retry);
  const held = await bed.held(retry);
  equal(Object.keys(held).length, MACHINES);
  const results = { reused: 0, created: 0, pending: 0, missing: 0 };
  for (const m of bed.machines(retry)) {
    const at = m.cluster + " " + m.name;
    equal(m.providerId, held[m.vmName], at);
    results[m.result!]++;
    if (kept[m.vmName]) {
      equal(m.result, "reused", at);
      equal(m.providerId, kept[m.vmName], at + " is another machine");
      equal(m.providerIdBefore, kept[m.vmName], at);
    } else equal(m.providerIdBefore, null, at);
  }
  assert.deepEqual(results, {
    reused: 5 + resumed,
    created: 4 - resumed,
    pending: 0,
    missing: 0,
  });
  const now = await bed.rig.creates();
  equal(now.length, MACHINES);
  assert(creates.every((c) => now.includes(c)), "a machine was made again");
  // One rule set per cluster, written once: the retry adds none.
  const { network } = bed.rig;
  if (network) {
    equal(Object.keys(network.owned()).length, CLUSTERS.length);
    equal(network.writes(), CLUSTERS.length);
  }
}

const ROWS: Record<string, { title: string; kinds: RigKind[]; run: Row }> = {
  "nine machines planned": {
    title: "nine creates in one reviewed plan, and nothing made",
    kinds: ["nox"],
    async run(bed) {
      const plan = await bed.plan();
      assert(plan.fingerprint);
      equal(plan.clusters.length, CLUSTERS.length);
      const machines = plan.clusters.flatMap((c) => c.machines);
      equal(machines.length, MACHINES);
      equal(new Set(machines.map((m) => m.vmName)).size, MACHINES);
      assert(machines.every((m) => m.action === "create"));
      await nothingMade(bed, []);
    },
  },

  "stopped with five of nine machines and retried": {
    title: "the provider has room for five: the retry keeps those five, by " +
      "provider ID, and makes only four",
    kinds: ["nox", "ssh"],
    async run(bed) {
      const plan = await bed.plan();
      await bed.rig.limit(5);
      const stopped = await bed.apply(plan.fingerprint!);
      equal(stopped.record.fingerprint, plan.fingerprint);
      const creates = await bed.rig.creates();
      equal(creates.length, 5);
      const kept = await bed.held(stopped);
      for (const m of bed.machines(stopped)) {
        const at = m.cluster + " " + m.name;
        equal(m.providerIdBefore, null, at);
        equal(m.providerId, kept[m.vmName] ?? null, at);
        equal(m.result, kept[m.vmName] ? "created" : "missing", at);
      }
      // Each cluster by itself: verified with all of its machines, else
      // stopped, and it says why.
      for (const name of CLUSTERS) {
        const c = stopped.of(name);
        if (c.machines.every((m) => m.result === "created")) {
          equal(c.status, "verified", name + ": " + c.reason);
        } else {
          equal(c.status, "blocked", name);
          assert.match(c.reason, bed.rig.limited);
        }
      }
      assert(stopped.record.status !== "verified");

      await bed.rig.limit(null);
      // That run ended by itself, so it heard of all five.
      equal(Object.keys(kept).length, 5);
      await fourMore(bed, await bed.apply(), kept, creates);
    },
  },

  "killed with five of nine machines and retried": {
    title: "swamp dies with a sixth create in flight: once the operator " +
      "releases the claims, the retry keeps the five and makes four",
    kinds: ["nox"],
    async run(bed) {
      const held = bed.rig.holdCreates!(5);
      await bed.cut(held.reached, "kill");
      held.drop();
      const creates = await bed.rig.creates();
      equal(creates.length, 5);

      // The dead run's claims stand: a new apply takes none over, and says
      // so for each cluster.
      const busy = await bed.apply();
      equal(busy.record.status, "failed");
      for (const name of CLUSTERS) {
        assert.match(busy.of(name).reason, /controller busy/, name);
      }
      await nothingMade(bed, creates);
      const kept = await bed.held(busy);
      for (const f of Object.values(bed.clusters)) {
        const { owner } = await load(f.root);
        assert(owner, "no claim was left");
        await releaseReconciled(f.root, owner.run, owner.generation);
      }
      await fourMore(bed, await bed.apply(), kept, creates, 1);
    },
  },
  "cancelled with five of nine machines and retried": {
    title: "cancelled with a sixth create in flight: no cluster keeps its " +
      "claim, the record says how each ended, and the retry makes four",
    kinds: ["nox"],
    async run(bed) {
      const held = bed.rig.holdCreates!(5);
      // Nox does not answer until after swamp has stopped the run.
      await bed.cut(held.reached, "cancel");
      held.drop();
      const creates = await bed.rig.creates();
      equal(creates.length, 5);
      const kept: Record<string, string> = {};
      let record: EnvironmentRun | null = null;
      for (const name of CLUSTERS) {
        const f = bed.clusters[name];
        const { owner, attempt } = await load(f.root);
        equal(owner, null, name + " kept its claim");
        const own = await latest(
          bed.cli,
          REVISIONS,
          `run-${bed.behavior(name)}-${attempt!.applyRunId}`,
        ) as RunRecord | null;
        assert(own?.finishedAt, name + " recorded no end");
        equal(own.status, "blocked", own.reason);
        record ??= await latest(
          bed.cli,
          REVISIONS,
          `environment-run-${ENVIRONMENT}-${own.environmentRunId}`,
        ) as EnvironmentRun | null;
        const row: Outcome = record!.clusters.find((c) =>
          c.cluster === bed.behavior(name)
        )!;
        assert.deepEqual([row.status, row.reason], [own.status, own.reason]);
        for (const vm of [f.vmName, ...f.workerMachines.keys()]) {
          const id = await bed.rig.owned(vm);
          if (id) kept[vm] = id;
        }
      }
      assert(record?.finishedAt);
      const retry = await bed.apply();
      // Whether the sixth create was in its cluster's journal by then.
      const resumed = bed.machines(retry)
        .filter((m) => m.result === "reused").length - 5;
      assert(resumed === 0 || resumed === 1, String(resumed));
      await fourMore(bed, retry, kept, creates, resumed);
    },
  },

  "one of three clusters fails and is retried": {
    title: "the other two verify and keep all they have, the record says " +
      "which failed and why, and the retry changes only that one",
    kinds: ["nox"],
    async run(bed) {
      const beta = bed.clusters.beta;
      const [, second] = [...beta.workerMachines.values()];
      const control = beta.workersDir + "/control.json";
      await Deno.writeTextFile(
        control,
        JSON.stringify({
          fail: { [`build-1@${second.address}:install`]: "no space left" },
        }),
      );
      const partial = await bed.apply();
      equal(partial.record.status, "partial");
      const failed = partial.of("beta");
      equal(failed.status, "blocked");
      equal(failed.phase, "worker");
      assert.match(failed.reason, /worker build-1 install: .*no space left/);
      await bed.verified(partial, ["alpha", "gamma"]);
      // Its machines are not taken away either.
      const held = await bed.held(partial);
      equal(Object.keys(held).length, MACHINES);
      for (const m of bed.machines(partial)) {
        equal(m.result, "created", m.cluster + " " + m.name);
        equal(m.providerId, held[m.vmName]);
      }
      const creates = await bed.rig.creates();
      equal(creates.length, MACHINES);
      const alpha = await bed.has("alpha");
      const gamma = await bed.has("gamma");

      // Again with the fault still there: it fails alone again.
      const again = await bed.apply();
      equal(again.record.status, "partial");
      equal(again.of("beta").status, "blocked");
      await bed.verified(again, ["alpha", "gamma"]);
      assert.deepEqual(await bed.has("alpha"), alpha);
      assert.deepEqual(await bed.has("gamma"), gamma);

      await Deno.remove(control);
      const retry = await bed.apply();
      await bed.verified(retry);
      for (const m of bed.machines(retry)) {
        equal(m.result, "reused", m.cluster + " " + m.name);
        equal(m.providerId, held[m.vmName]);
      }
      assert.deepEqual(await bed.has("alpha"), alpha);
      assert.deepEqual(await bed.has("gamma"), gamma);
      await nothingMade(bed, creates);
    },
  },

  "a machine that does not match is refused": {
    title: "someone else's machine, a changed size in the spec and a machine " +
      "resized behind the provider: each refused, reported, never reused",
    kinds: ["nox"],
    async run(bed) {
      const { alpha, beta, gamma } = bed.clusters;
      const nth = (f: Fixture, i: number) => [...f.workerMachines.keys()][i];
      const { foreign, backend, resize } = bed.rig;
      const theirs = nth(alpha, 0);
      const id = foreign!(theirs);
      const first = await bed.apply();
      equal(first.record.status, "partial");
      const collision = (run: Applied) => {
        const c = run.of("alpha");
        equal(c.status, "blocked");
        assert.match(c.reason, /build-0.*VM name collision/);
        assert(c.machines.every((m) => m.result === "missing"));
        // Its ID is on no record of the run, and it is as it was.
        assert(!JSON.stringify(run.record).includes(id));
        equal(backend!(theirs)?.id, id);
      };
      collision(first);
      await bed.verified(first, ["beta", "gamma"]);
      const creates = await bed.rig.creates();
      equal(creates.length, 6);
      const held = await bed.held(first);
      equal(held[theirs], undefined);
      const was = [await bed.has("beta"), await bed.has("gamma")];

      // Beta's spec asks for larger workers than it has. One of gamma's was
      // given fewer CPUs behind the provider's back.
      await bed.propose("beta", {
        workerPools: [{ ...POOL, sizeClass: "larger" }],
      });
      const shrunk = nth(gamma, 1);
      resize!(shrunk, 1);
      const second = await bed.apply();
      equal(second.record.status, "failed");
      collision(second);
      equal(second.of("beta").status, "blocked");
      assert.match(
        second.of("beta").reason,
        /machine below the requested size: build-0/,
      );
      equal(second.of("gamma").status, "blocked");
      assert.match(
        second.of("gamma").reason,
        /build-1.*VM binding missing or changed/,
      );
      // Nothing was made, resized or replaced for any of them.
      await nothingMade(bed, creates);
      equal(backend!(shrunk)?.id, held[shrunk]);
      equal(backend!(shrunk)?.cpus, 1);
      equal(backend!(nth(beta, 0))?.cpus, bed.rig.poolClass.cpus);
      const now = [await bed.has("beta"), await bed.has("gamma")];
      for (const [i, before] of was.entries()) {
        // The size is part of what the cluster was asked for: its scope.
        const { scope: _, ...journal } = before.journal;
        const { scope: __, ...after } = now[i].journal;
        assert.deepEqual(after, journal);
        assert.deepEqual(now[i].member, before.member);
        assert.deepEqual(now[i].workers, before.workers);
        assert.deepEqual(now[i].machines, before.machines);
      }

      // Beta's and gamma's machines match again: the same six are reused.
      await bed.propose("beta");
      resize!(shrunk, bed.rig.poolClass.cpus);
      const third = await bed.apply();
      collision(third);
      await bed.verified(third, ["beta", "gamma"]);
      for (const m of bed.machines(third)) {
        if (m.cluster === "alpha") continue;
        equal(m.result, "reused", m.cluster + " " + m.name);
        equal(m.providerId, held[m.vmName]);
      }
      await nothingMade(bed, creates);
    },
  },

  "two environment applies at once": {
    title: "each cluster takes one of them, nine machines are made in all, " +
      "and a repeat after success makes none",
    kinds: ["nox"],
    async run(bed) {
      const { fingerprint } = await bed.plan();
      const runs = await Promise.all([
        bed.apply(fingerprint!),
        bed.apply(fingerprint!),
      ]);
      assert(runs[0].id !== runs[1].id);
      for (const name of CLUSTERS) {
        const [won, ...more] = runs.filter((r) =>
          r.of(name).status === "verified"
        );
        const said = JSON.stringify(runs.map((r) => r.of(name)));
        assert(won && !more.length, name + " took not one of them: " + said);
        await bed.verified(won, [name]);
        const lost = runs.find((r) => r !== won)!.of(name);
        assert(["blocked", "refused"].includes(lost.status), said);
        assert.match(lost.reason, /controller busy|stale plan/, said);
        assert(lost.runId !== won.of(name).runId);
        assert(
          won.of(name).machines.every((m) => m.result === "created"),
          said,
        );
        assert(lost.machines.every((m) => m.result !== "created"), said);
      }
      const creates = await bed.rig.creates();
      equal(creates.length, MACHINES);
      const held = await bed.held(runs[0]);
      equal(Object.keys(held).length, MACHINES);

      const was = await Promise.all(CLUSTERS.map((name) => bed.has(name)));
      const repeat = await bed.apply();
      equal(repeat.record.status, "verified");
      await bed.verified(repeat);
      for (const m of bed.machines(repeat)) {
        equal(m.result, "reused", m.cluster + " " + m.name);
        equal(m.providerId, held[m.vmName]);
        equal(m.providerIdBefore, held[m.vmName]);
      }
      await nothingMade(bed, creates);
      assert.deepEqual(
        await Promise.all(CLUSTERS.map((name) => bed.has(name))),
        was,
      );
    },
  },
};

export const rowNames = Object.entries(ROWS).flatMap(([name, { kinds }]) =>
  kinds.map((kind) => kind + ": " + name)
);
const bare = (name: string) => name.replace(/^\w+: /, "");
/** What each row proves, for the test names. */
export const rowTitle = (name: string) => ROWS[bare(name)].title;

async function check(name: string) {
  const base = Deno.env.get("TMPDIR")!;
  await offline();
  const kind = name.slice(0, name.indexOf(":")) as RigKind;
  const bench = await openBench(base, { key: await generateTlsKey() });
  const { repo } = bench;
  const printed: string[] = [];
  const cli = repoCli(repo, printed);
  const { audit, scan } = await secretScan(bench, printed);
  const line: RowLine = { name, ok: true, ms: 0 };
  const failed = (error: unknown, limit: number) => {
    line.ok = false;
    const text = String((error as Error).stack ?? error).slice(0, limit);
    line.error = line.error ? line.error + "\n" + text : text;
  };
  const started = performance.now();
  let opened: Fixture[] = [];
  try {
    opened = await Fixture.openShared(bench, kind, CLUSTERS, {
      execution: "remote-only",
      pools: [POOL],
    });
    const { rig } = opened[0];
    const classes = await installAster(
      repo,
      (type, name, args) => repo.define(type, name, args),
      [rig],
    );
    // A class larger than the rig's own, for the row that changes a size.
    const { name: _, ...size } = rig.poolClass;
    await repo.define("@ehazlett/aster/size-class", "aster-size-larger", {
      name: "larger",
      ...size,
      cpus: 2 * size.cpus,
    });
    for (const c of [...classes, "larger"]) {
      await cli.swamp(["behavior", "run", "aster-size-" + c, "record"]);
    }
    await cli.swamp(["behavior", "run", rig.behavior, "capabilities"]);
    const bed = new Bed(
      cli,
      repo.dir,
      printed,
      Object.fromEntries(CLUSTERS.map((c, i) => [c, opened[i]])),
    );
    for (const c of CLUSTERS) {
      await cli.swamp([
        "behavior",
        "create",
        "@ehazlett/swamp/cluster",
        bed.behavior(c),
        "--global-arg",
        "stateDir=" + bed.clusters[c].root,
      ]);
      await bed.propose(c);
    }
    await ROWS[bare(name)].run(bed);
  } catch (error) {
    failed(error, 5000);
  }
  try {
    // What an operator would read about the runs is output too.
    for (const w of ["aster-environment-apply", "aster-cluster-apply"]) {
      const report = await cli.swamp([
        "report",
        "get",
        "@swamp/workflow-summary",
        "--workflow",
        "@ehazlett/aster/" + w,
      ], "any");
      if (!line.ok) line.error += "\n" + report.out.slice(-1500);
    }
    await opened[0]?.rig.flush();
    const report = await scan(opened);
    line.audit = {
      files: report.files,
      printed: report.printed,
      secrets: report.secrets.length,
    };
  } catch (error) {
    failed(error, 1000);
  }
  for (const f of opened) await f.close().catch((error) => failed(error, 1000));
  await bench.sshd.stop();
  line.ms = Math.round(performance.now() - started);
  if (audit.find(JSON.stringify(line))) {
    line.ok = false;
    line.error = "a secret is in a failure";
  }
  console.log(JSON.stringify(line));
  if (!line.ok) Deno.exit(1);
}

/** Run the rows side by side, each in a sandbox of its own. */
export const runRows = (names: string[]) =>
  runGroups<RowLine>(
    new URL(import.meta.url),
    names.map((name) => [name]),
    costs.environment,
  );

if (import.meta.main) {
  const names = Deno.args.length ? Deno.args : rowNames;
  for (const n of names) assert(rowNames.includes(n), "unknown: " + n);
  if (insideSandbox()) await check(names[0]);
  else {
    const result = await runRows(names);
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.slice(-8000));
      Deno.exit(1);
    }
  }
}
