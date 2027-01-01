import { describe, expect, test } from "bun:test";
import type { DataRecord } from "@swamp-club/app-sdk";
import { openOperation } from "../lifecycle/lifecycle.ts";
import {
  address,
  apply,
  authoritative,
  inspection,
  observation,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import { layoutOf, topologyOf } from "../topology/topology.ts";
import { WORKFLOWS } from "../wizard/wizard.ts";
import {
  accessProblem,
  addressOf,
  failedTry,
  keyCheckOf,
  keyCommand,
  namesOf,
  needsKey,
} from "./address.ts";
import { clusterModels, clusterRow } from "./clusters.ts";

const AT = "2026-12-18T02:00:00.000Z";
const signIn = { url: "https://club.example.com/device", code: "ABCD-EFGH" };
const models = (
  records: DataRecord[],
  runs: DataRecord[] = [],
  state: "present" | "absent" = "present",
) =>
  clusterModels(
    [
      apply("ci", "finalize", "verified", "2026-12-18T00:30:00.000Z"),
      ...records,
    ],
    [
      revision("ci", 1, "standalone", [], state),
      authoritative("ci", 1, state),
      observation(
        "ci",
        inspection("ci", "running"),
        "2026-12-18T01:00:00.000Z",
      ),
      runRecord("ci", "run1", "verified", "2026-12-18T00:30:00.000Z"),
      ...runs,
    ],
  );
const of = (...a: Parameters<typeof models>) => models(...a).get("ci")!;
const run = (kind: string, id: string, status: string, at = AT, more = {}) =>
  runRecord("ci", id, status, at, 1, { kind, startedAt: at, ...more });

describe("how an address stands", () => {
  test("from the cluster's record", () => {
    const state = (status: string) =>
      addressOf(of([address("ci", status)]))?.state ?? null;
    expect(
      ["open", "kept", "progress", "waiting", "stopped", "closed"].map(state),
    ).toEqual(["open", "open", "working", "waiting", "stopped", null]);
    expect(addressOf(of([]))).toBeNull();
    expect(addressOf(of([address("ci", "open")], [], "absent"))).toBeNull();
  });

  test("the link and the code only while it waits, and only an https one", () => {
    const waiting = (s: unknown) =>
      addressOf(of([address("ci", "waiting", { signIn: s })]))!.signIn;
    expect(waiting(signIn)).toEqual(signIn);
    expect(waiting({ ...signIn, url: "javascript:alert(1)" })).toBeNull();
    expect(addressOf(of([address("ci", "open", { signIn })]))!.signIn)
      .toBeNull();
    expect(
      addressOf(of([address("ci", "open", { hostname: "a/b@c" })]))!.hostname,
    ).toBeNull();
  });

  test("a record left on the way by a run that is over is half done", () => {
    const records = [address("ci", "waiting", { signIn })];
    expect(addressOf(of(records, [run("public", "pub1", "running")]))!.state)
      .toBe("waiting");
    expect(addressOf(of(records, [run("public", "pub1", "blocked")]))!.state)
      .toBe("stopped");
  });

  test("a refused try leaves what is there, and is told", () => {
    const m = of([
      address("ci", "open"),
      address(
        "ci",
        "refused",
        { run: "pub2" },
        "refused",
        "2026-12-18T03:00:00.000Z",
      ),
    ], [run("public", "pub2", "refused", "2026-12-18T03:00:00.000Z")]);
    expect(addressOf(m)!.state).toBe("open");
    expect(failedTry(m)!.runId).toBe("pub2");
  });
});

describe("the cluster beside its address", () => {
  test("a failed address is no failed cluster", () => {
    const m = of([address("ci", "closed")], [run("public", "pub1", "failed")]);
    expect(clusterRow(m).status).toBe("verified");
  });

  test("a stopped one goes on with the same people, until a later one ends", () => {
    const request = { admins: ["alice"], collectives: ["example-team"] };
    const stopped = run("public", "pub1", "blocked", AT, { request });
    expect(openOperation(of([address("ci", "stopped")], [stopped]))!.goOn)
      .toEqual({
        workflow: WORKFLOWS.public,
        inputs: { cluster: "ci", ...request },
      });
    expect(openOperation(of([address("ci", "closed")], [
      stopped,
      run("private", "pub2", "verified", "2026-12-18T03:00:00.000Z"),
    ]))).toBeNull();
  });

  test("on the map: a cell above the serve, that moves nothing without one", () => {
    const at = (records: DataRecord[]) => {
      const t = topologyOf(models(records), null);
      return { l: layoutOf(t, null), health: t.clusters[0].health.label };
    };
    const none = at([]);
    expect(none.l.addresses).toEqual([]);
    const open = at([address("ci", "open")]);
    const [a] = open.l.addresses;
    const [c] = open.l.clusters;
    expect(a.y + a.h).toBeLessThan(c.y);
    expect(a.x).toBe(c.x);
    expect(open.l.height).toBeGreaterThanOrEqual(none.l.height);
    expect(open.l.lines.some((l) => l.tone === "success" && !l.dashed))
      .toBe(true);
    expect(at([address("ci", "waiting", { signIn })]).health)
      .toBe("Waiting for your approval");
    expect(at([address("ci", "stopped")]).health)
      .toBe("Public address half done");
  });
});

describe("who gets in, as typed", () => {
  test("names apart by commas or spaces", () => {
    expect(namesOf(" @alice, bob\ncarol,, alice")).toEqual([
      "alice",
      "bob",
      "carol",
    ]);
  });

  test("what is wrong, in words", () => {
    const says = (admins: string, collectives = "") =>
      accessProblem({ on: true, admins, collectives });
    expect(says("alice", "example-team")).toBe("");
    expect(says("", "example-team")).toMatch(/at least one person/);
    expect(says("alice@example.com")).toMatch(/not a Swamp Club name/);
    expect(says(Array.from({ length: 17 }, (_, i) => `u${i}`).join()))
      .toMatch(/At most 16/);
  });
});

test("a refusal over the Hub's key comes with how to make one", () => {
  const why =
    "the shared Swamp Club key lacks oauth:manage: make a new one with swamp auth token create";
  expect(needsKey(why)).toBe(true);
  // As a run from before says it.
  expect(needsKey("make one with club-key.sh (Aster's README)")).toBe(true);
  for (const other of ["the address does not answer (no reply)", "", null]) {
    expect(needsKey(other)).toBe(false);
  }
});

test("the commands for a key name this Hub and where its key goes", () => {
  const usual = keyCommand("https://hub.example.com");
  expect(usual).toContain("HUB=https://hub.example.com\n");
  expect(usual).toContain("--scopes 'serve:*,oauth:manage'");
  for (const key of ["member-club", "member-signin"]) {
    expect(usual).toContain(`swamp vault put aster ${key} `);
  }
  const check = keyCheckOf({
    status: "refused",
    reason: "lacks oauth:manage",
    club: { vault: "keys", key: "club" },
    signin: { vault: "keys", key: "x; rm" },
  });
  expect(check.state).toBe("refused");
  const own = keyCommand("https://hub.example.com", check.place);
  expect(own).toContain("swamp vault put keys club ");
  // Nothing that is no plain name gets into a command.
  expect(own).toContain("swamp vault put aster member-signin ");
});

test("a check that says nothing known refuses nothing", () => {
  expect(keyCheckOf({}).state).toBe("unknown");
  expect(keyCheckOf({ status: "fits", reason: "" }).state).toBe("fits");
});
