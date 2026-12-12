/**
 * The family's vaults are vm-keys, gateway and providers (they were
 * nox-vm-keys, nox-gateway and nox-providers). Every workflow that lists its
 * vaults allows each new name beside its old one, so records written before
 * the rename (each stored secret names its vault) still resolve; nested
 * workflows intersect their lists with their callers', so a caller missing a
 * new name would refuse it. No workflow reads or writes a renamed vault by its
 * old name. The one exception is nox's own migrate-signal-<vm> secrets, which
 * nox's UI writes to nox-providers.
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { CONSOLE_KEY_VAULT } from "../vm/cloud-hypervisor.ts";
import { GATEWAY_VAULT } from "../pki/_lib/pki.ts";

const RENAMED: Record<string, string> = {
  "nox-vm-keys": "vm-keys",
  "nox-gateway": "gateway",
  "nox-providers": "providers",
};

const DIRS = [
  "./workflows/",
  "./workflows/e2e/",
  "../vm/workflows/",
  "../vm/workflows/e2e/",
  "../volume/strata/workflows/",
  "../volume/strata/workflows/e2e/",
  "../gateway/workflows/",
  "../lb/workflows/",
  "../lb/workflows/e2e/",
];

async function workflows(): Promise<{ file: string; text: string }[]> {
  const out: { file: string; text: string }[] = [];
  for (const rel of DIRS) {
    const dir = new URL(rel, import.meta.url);
    for await (const e of Deno.readDir(dir)) {
      if (!e.isFile || !e.name.endsWith(".yaml")) continue;
      out.push({
        file: rel + e.name,
        text: await Deno.readTextFile(new URL(e.name, dir)),
      });
    }
  }
  return out;
}

Deno.test("behaviors write to the new vault names", () => {
  assertEquals(CONSOLE_KEY_VAULT, "vm-keys");
  assertEquals(GATEWAY_VAULT, "gateway");
});

Deno.test("every vaults: list allows each new name beside its old one", async () => {
  const bad: string[] = [];
  for (const { file, text } of await workflows()) {
    const list = (parse(text) as { vaults?: string[] }).vaults;
    if (!list) continue;
    for (const [old, now] of Object.entries(RENAMED)) {
      const hasOld = list.includes(old);
      const hasNew = list.includes(now);
      if (hasOld !== hasNew) bad.push(`${file}: ${old} / ${now}`);
    }
  }
  assertEquals(bad, []);
});

Deno.test("no workflow reads or writes a renamed vault by its old name", async () => {
  const bad: string[] = [];
  for (const { file, text } of await workflows()) {
    for (const old of Object.keys(RENAMED)) {
      for (
        const m of text.matchAll(
          new RegExp(`vault\\.get\\("${old}", *([^)]*)\\)`, "g"),
        )
      ) {
        if (old === "nox-providers" && m[1].startsWith('"migrate-signal-"')) {
          continue;
        }
        bad.push(`${file}: vault.get("${old}", ${m[1]})`);
      }
      if (new RegExp(`vaultName: *${old}\\b`).test(text)) {
        bad.push(`${file}: vaultName ${old}`);
      }
    }
  }
  assertEquals(bad, []);
});
