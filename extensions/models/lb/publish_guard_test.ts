/**
 * lb-create, lb-update and lb-rename skip their `ports` step when no listener
 * is published, now or before. The guard reads the raw `listeners` input, where
 * `publish` may be missing (the schema's default does not reach the input
 * list's items), so it must read `publish` as optional. These tests evaluate
 * each guard as swamp does (the same CEL library and options, `data.latest`
 * null on a miss).
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

type Step = { name: string; guard?: string };
type Workflow = { jobs: { name: string; steps: Step[] }[] };

async function portsGuard(file: string): Promise<string> {
  const wf = parse(
    await Deno.readTextFile(new URL(`./workflows/${file}`, import.meta.url)),
  ) as Workflow;
  const g = wf.jobs.find((j) => j.name === "ports")?.steps.find((s) =>
    s.name === "set"
  )?.guard;
  if (!g) throw new Error(`${file}: no ports/set guard`);
  const m = g.match(/^\$\{\{(.*)\}\}$/s);
  if (!m) throw new Error(`${file}: guard is not one expression`);
  return m[1].trim();
}

class DataNs {
  constructor(readonly recs: Record<string, unknown>) {}
}

function env(): Environment {
  const e = new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });
  e.registerType("DataNs", DataNs);
  e.registerFunction(
    "DataNs.latest(string, string): dyn",
    (r: DataNs, model: string, name: string) =>
      r.recs[`${model}/${name}`] ?? null,
  );
  return e;
}

const ssh = { name: "ssh", protocol: "tcp", port: 2222, pool: "ssh" };

function skips(
  expr: string,
  listeners: unknown[],
  ports: unknown[] | null = null,
): boolean {
  const recs: Record<string, unknown> = ports === null
    ? {}
    : { "gateway-routes/ports": { attributes: { ports } } };
  const v = env().evaluate(expr, {
    inputs: {
      name: "web",
      from: "web",
      to: "web2",
      skipRoute: false,
      listeners,
    },
    data: new DataNs(recs),
  });
  assertEquals(typeof v, "boolean");
  return v as boolean;
}

for (const file of ["lb-create.yaml", "lb-update.yaml", "lb-rename.yaml"]) {
  Deno.test(`${file}: a listener without publish skips the ports step`, async () => {
    const expr = await portsGuard(file);
    assertEquals(skips(expr, [ssh]), true);
    assertEquals(skips(expr, []), true);
  });

  Deno.test(`${file}: publish false skips, publish true runs`, async () => {
    const expr = await portsGuard(file);
    assertEquals(skips(expr, [{ ...ssh, publish: false }]), true);
    assertEquals(skips(expr, [ssh, { ...ssh, publish: true }]), false);
  });

  Deno.test(`${file}: ports published before still run the step`, async () => {
    const expr = await portsGuard(file);
    assertEquals(skips(expr, [ssh], [{ lb: "web", port: 2222 }]), false);
    assertEquals(skips(expr, [ssh], [{ lb: "other", port: 2222 }]), true);
  });
}
