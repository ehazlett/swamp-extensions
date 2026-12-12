/**
 * `local` is the host name of this machine (local mode): records are named
 * with it (`host-local`, `<network>-local`, `overlay-<net>-local`), and every
 * placement maps it to the empty target, which runs the step here. Every
 * `target:` in the family's workflows (vm, volume/strata, gateway, lb, nox,
 * network/overlay) is a literal "" or maps `local` that way; these tests read
 * each one, check its shape, and evaluate it as swamp does (the same CEL
 * library and options) with the host value `local` and with a worker name.
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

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
  "../network/overlay/workflows/",
];

type Target = { file: string; value: string };

async function targets(): Promise<Target[]> {
  const out: Target[] = [];
  const walk = (o: unknown, file: string) => {
    if (Array.isArray(o)) return o.forEach((x) => walk(x, file));
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "target" && typeof v === "string") {
        out.push({ file, value: v.trim() });
      } else walk(v, file);
    }
  };
  for (const dir of DIRS) {
    const url = new URL(dir, import.meta.url);
    for await (const e of Deno.readDir(url)) {
      if (!e.isFile || !e.name.endsWith(".yaml")) continue;
      const file = dir + e.name;
      walk(parse(await Deno.readTextFile(new URL(e.name, url))), file);
    }
  }
  return out;
}

const env = () =>
  new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });

const SIMPLE = /^([A-Za-z_][A-Za-z0-9_.]*) == "local" \? "" : \1$/;
const BOUND = /^cel\.bind\(w, (.*), w == "local" \? "" : w\)$/s;

/** The expression inside `${{ }}`, or null for a literal. */
const exprOf = (v: string) => v.match(/^\$\{\{(.*)\}\}$/s)?.[1].trim() ?? null;

/** A variables object where `path` (e.g. `self.m.attributes.worker`) is `v`. */
function varsAt(path: string, v: string): Record<string, unknown> {
  const parts = path.split(".");
  let o: unknown = v;
  for (const p of parts.slice(1).reverse()) o = { [p]: o };
  return { [parts[0]]: o };
}

Deno.test('every target is "" or maps local to the empty target', async () => {
  const all = await targets();
  const bad = all.filter((t) => {
    if (t.value === "") return false;
    const e = exprOf(t.value);
    return e === null || !(SIMPLE.test(e) || BOUND.test(e));
  }).map((t) => `${t.file}: target ${t.value}`);
  assertEquals(bad, []);
  // The family places steps on hosts in well over a hundred places.
  assertEquals(all.length > 150, true, `only ${all.length} targets found`);
});

Deno.test("a simple target runs local here and a worker name there", async () => {
  for (const t of await targets()) {
    const e = exprOf(t.value);
    const path = e?.match(SIMPLE)?.[1];
    if (!e || !path) continue;
    assertEquals(env().evaluate(e, varsAt(path, "local")), "", t.file);
    assertEquals(env().evaluate(e, varsAt(path, "sw-1")), "sw-1", t.file);
  }
});

Deno.test("a bound target runs local here and a worker name there", async () => {
  for (const t of await targets()) {
    const e = exprOf(t.value);
    const inner = e?.match(BOUND)?.[1];
    if (!e || !inner) continue;
    // Swap the inner expression for a variable: the mapping around it is what
    // is under test, and its shape is pinned by the regex.
    const mapped = e.replace(inner, "host");
    assertEquals(env().evaluate(mapped, { host: "local" }), "", t.file);
    assertEquals(env().evaluate(mapped, { host: "sw-1" }), "sw-1", t.file);
    env().parse(e);
  }
});
