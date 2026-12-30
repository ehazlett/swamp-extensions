import { describe, expect, test } from "bun:test";
import {
  apply,
  authoritative,
  plan,
  refreshed,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import { clusterModels } from "./clusters.ts";
import {
  addressSummary,
  backupsSummary,
  buildDate,
  credentialsSummary,
  lastBackup,
  matches,
  repairSummary,
  runLines,
  workersSummary,
} from "./summary.ts";

const NOW = Date.parse("2026-12-18T03:00:00.000Z");
const of = (...more: ReturnType<typeof revision>[]) =>
  clusterModels(
    [
      plan("ci"),
      apply("ci", "finalize", "verified", "2026-12-18T00:00:00.000Z"),
    ],
    [
      revision("ci", 1, "distributed", [{ name: "build", replicas: 2 }]),
      authoritative("ci", 1),
      ...more,
    ],
  ).get("ci")!;
const clean = (credentials: unknown[] = []) =>
  refreshed("ci", { status: "clean", findings: [], credentials });

describe("a cluster in a few words", () => {
  test("nothing read yet is said so, never as fine", () => {
    const m = of();
    expect(workersSummary(m).text).toBe("2 in pool build");
    expect(backupsSummary(m).text).toBe("Not read yet");
    expect(credentialsSummary(m, NOW).text).toBe("Not read yet");
    expect(repairSummary(m).text).toBe("Not checked yet");
    expect(matches(m).ok).toBe(false);
    expect(addressSummary(m).text).toBe("None");
  });

  test("drift asks for a look; a clean report does not", () => {
    expect(repairSummary(of(refreshed("ci", {})))).toEqual({
      text: "2 things differ",
      attention: true,
    });
    expect(matches(of(clean()))).toEqual({ text: "Yes", ok: true });
  });

  test("a report from before a change is not the cluster now", () => {
    const m = of(
      clean(),
      runRecord("ci", "r2", "verified", "2026-12-18T02:30:00.000Z"),
    );
    expect(matches(m).ok).toBe(false);
    expect(repairSummary(m).text).toBe("Changed since the last check");
  });

  test("credentials: the first to end, and any that did", () => {
    const at = (expiresAt: string | null, state = "ok") => ({
      of: "serve",
      kind: "admin-token",
      expiresAt,
      state,
    });
    const said = (...c: unknown[]) => credentialsSummary(of(clean(c)), NOW);
    expect(said(at("2027-06-01T00:00:00.000Z"), at("2026-12-20T04:00:00.000Z")))
      .toEqual({
        text: "All valid, first one ends in 2 days",
        attention: false,
      });
    // Ended since the report was made.
    expect(said(at("2026-12-18T02:30:00.000Z"))).toEqual({
      text: "1 ended",
      attention: true,
    });
    expect(said(at(null, "unknown")).attention).toBe(true);
  });

  test("the last backup is the newest, whatever their order", () => {
    const m = of(refreshed("ci", null, undefined, [
      { id: "a", createdAt: "2026-12-10T00:00:00.000Z" },
      { id: "b", createdAt: "2026-12-17T00:00:00.000Z" },
      { id: "c", createdAt: "2026-12-12T00:00:00.000Z" },
    ]));
    expect(lastBackup(m)).toBe("2026-12-17T00:00:00.000Z");
    expect(backupsSummary(m).text).toStartWith("3 kept, last one ");
  });

  test("a build says its day, and one that has none says itself", () => {
    expect(buildDate("20261223.042051.0-sha.880b5727")).toContain("23");
    expect(buildDate("custom")).toBe("custom");
    expect(buildDate(null)).toBe("–");
  });

  test("runs, newest first, with how long each took", () => {
    const m = of(
      runRecord("ci", "r1", "verified", "2026-12-18T00:16:00.000Z"),
      runRecord("ci", "r2", "blocked", "2026-12-18T01:00:00.000Z", 1, {
        kind: "backup",
        startedAt: "2026-12-18T00:59:00.000Z",
        finishedAt: null,
        outcome: "failed",
      }),
    );
    expect(runLines(m).map((r) => [r.what, r.status, r.ms])).toEqual([
      ["Backup", "blocked", null],
      ["Apply", "verified", 360_000],
    ]);
  });
});
