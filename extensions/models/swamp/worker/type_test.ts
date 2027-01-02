import { assertEquals } from "jsr:@std/assert@1.0.19";
import { model } from "./worker.ts";

// A definition with no upgrade after its version is "stranded", and swamp
// warns about it on each run.
Deno.test("worker: every earlier version has an upgrade that keeps the arguments", () => {
  assertEquals(model.upgrades.map((u) => u.toVersion), [
    "2026.12.20.1",
    "2026.12.20.2",
    "2026.12.21.1",
    "2026.12.23.1",
    "2026.12.23.2",
    "2026.12.23.3",
    "2026.12.23.4",
    "2026.12.23.5",
    "2027.01.01.1",
    "2027.01.02.1",
    model.version,
  ]);
  // a live Hub's worker definition holds no settings.
  let args: Record<string, unknown> = {};
  for (const u of model.upgrades) args = u.upgradeAttributes(args);
  assertEquals(args, {});
});
