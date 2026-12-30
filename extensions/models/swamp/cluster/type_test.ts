import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { model } from "./cluster.ts";

// swamp runs every upgrade whose toVersion is after the definition's version;
// a definition with none after it is "stranded" and warned about on each run.
const after = (a: string, b: string) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

Deno.test("cluster: every earlier version has an upgrade that keeps stateDir", () => {
  const versions = model.upgrades.map((u) => u.toVersion);
  assertEquals(versions.at(-1), model.version);
  for (let i = 1; i < versions.length; i++) {
    assert(after(versions[i], versions[i - 1]), versions[i]);
  }
  // demo-lab on a Hub was made by 2026.12.18.6.
  for (const from of ["2026.12.16.1", "2026.12.18.6", "2026.12.20.2"]) {
    const steps = model.upgrades.filter((u) => after(u.toVersion, from));
    assert(steps.length > 0, from);
    let args: Record<string, unknown> = { stateDir: "/var/lib/x" };
    for (const s of steps) args = s.upgradeAttributes(args);
    assertEquals(args, { stateDir: "/var/lib/x" });
    model.globalArguments.parse(args);
  }
});

Deno.test("cluster: live SSH readiness waits for a fresh VM to boot", async () => {
  const { operationWaits, readinessWaits } = await import("./state.ts");
  const total = (w: number[]) => w.reduce((a, b) => a + b, 0);
  const live = readinessWaits(true);
  assertEquals(live[0], 0);
  // About a minute to boot a Nox VM; within 2 minutes, at most 14 checks: a
  // method may make 100 calls. One that is up is seen soon.
  assert(total(live) >= 90000 && total(live) <= 120000, String(total(live)));
  assert(live.length <= 14);
  assert(live.slice(0, 7).every((w) => w <= 3000));
  // The first four are what a delete or a create is waited for.
  assertEquals(total(operationWaits(true).slice(0, 4)), 30000);
  // The simulation keeps its quick checks.
  assertEquals(readinessWaits(false), [0, 500, 500, 500]);
});

Deno.test("the files the sandboxes install import no other file of ours", async () => {
  // A file missing there makes swamp drop the type, and only on Linux.
  const { shipped } = await import("./fixture.ts");
  const root = new URL("../../", import.meta.url);
  const all = new Set(
    Object.entries(shipped).flatMap(([dir, names]) =>
      names.map((name) => new URL(dir + "/" + name, root).href)
    ),
  );
  for (const file of all) {
    const code = await Deno.readTextFile(new URL(file));
    for (const [, path] of code.matchAll(/ from\s+"(\.[^"]+)"/g)) {
      const used = new URL(path, file).href;
      assert(all.has(used), file + " imports " + path);
    }
  }
});
