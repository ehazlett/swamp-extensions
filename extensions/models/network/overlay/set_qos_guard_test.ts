/**
 * network-set-qos skips its `set` step when the profiles and path rules are
 * already these (or the network is gone). A record from before path rules has
 * no `paths`, so the guard reads it as none. Evaluated as swamp does (the same
 * CEL library and options, `data.latest` null on a miss).
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

type Step = { name: string; guard?: string };
type Workflow = { jobs: { name: string; steps: Step[] }[] };

const wf = parse(
  await Deno.readTextFile(
    new URL("./workflows/network-set-qos.yaml", import.meta.url),
  ),
) as Workflow;
const guard = wf.jobs[0].steps.find((s) => s.name === "set")!.guard!;
const expr = guard.match(/^\$\{\{(.*)\}\}$/s)![1].trim();

class DataNs {
  constructor(readonly recs: Record<string, unknown>) {}
}

function skips(
  inputs: { owner?: string; profiles?: unknown[]; paths?: unknown[] },
  qos: Record<string, unknown> | null,
  net = true,
): boolean {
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
  const owner = inputs.owner ?? "";
  const recs: Record<string, unknown> = {};
  if (net) recs["overlay-lab/network"] = { attributes: { name: "lab" } };
  if (qos) {
    recs[`overlay-lab/${owner ? `qos-${owner}` : "qos"}`] = {
      attributes: qos,
    };
  }
  const v = e.evaluate(expr, {
    inputs: { network: "lab", owner, profiles: [], paths: [], ...inputs },
    data: new DataNs(recs),
  });
  assertEquals(typeof v, "boolean");
  return v as boolean;
}

const prof = [{ match: "web", up: { rate: "1mbit" } }];
const path = [{ from: "web", to: "db", delay: "40ms" }];

Deno.test("network-set-qos: skipped when profiles and paths are already these", () => {
  assertEquals(
    skips({ profiles: prof, paths: path }, { profiles: prof, paths: path }),
    true,
  );
  assertEquals(skips({ profiles: prof }, { profiles: prof, paths: [] }), true);
  assertEquals(skips({}, null), true, "nothing to set, nothing there");
  assertEquals(skips({ owner: "sim" }, null), true);
  assertEquals(skips({ paths: path }, null, false), true, "network gone");
});

Deno.test("network-set-qos: a record from before path rules (no paths) reads as none", () => {
  assertEquals(skips({ profiles: prof }, { profiles: prof }), true);
  assertEquals(
    skips({ profiles: prof, paths: path }, { profiles: prof }),
    false,
  );
});

Deno.test("network-set-qos: runs when the paths change, or are new", () => {
  assertEquals(
    skips({ profiles: prof, paths: [] }, { profiles: prof, paths: path }),
    false,
  );
  assertEquals(skips({ paths: path }, null), false);
  assertEquals(skips({ owner: "sim", paths: path }, null), false);
  assertEquals(
    skips({ paths: [{ ...path[0], delay: "50ms" }] }, {
      profiles: [],
      paths: path,
    }),
    false,
  );
});
