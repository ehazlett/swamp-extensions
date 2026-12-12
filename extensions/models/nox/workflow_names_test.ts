/**
 * Every workflow of nox, vm, volume/strata, gateway, lb and network/overlay carries its
 * package's name (the collective `swamp extension push` requires), and every
 * nested workflow call names a workflow one of those packages defines. The e2e
 * suites ship under their final names: vm's own under `@ehazlett/vm/e2e-`,
 * the ones across packages (in nox until the split) under `@ehazlett/e2e/`.
 * Workflows that moved out of nox (vm's, volume/strata's, gateway's, lb's)
 * keep their `@ehazlett/nox/` names until the split's final rename
 * (swamp-extens-10); new ones (vm's NAT-only create-vm, delete-vm, rename-vm
 * and vm-action, and gateway's gateway-add, which nox's wrap) start with their
 * final names.
 */

const DIRS: [string[], string][] = [
  [["@ehazlett/nox/"], "./workflows/"],
  [["@ehazlett/e2e/"], "./workflows/e2e/"],
  [["@ehazlett/nox/", "@ehazlett/vm/"], "../vm/workflows/"],
  [["@ehazlett/vm/e2e-"], "../vm/workflows/e2e/"],
  [["@ehazlett/nox/volume-"], "../volume/strata/workflows/"],
  [["@ehazlett/nox/gateway-", "@ehazlett/gateway/"], "../gateway/workflows/"],
  [["@ehazlett/nox/lb-"], "../lb/workflows/"],
  [["@ehazlett/network/overlay/"], "../network/overlay/workflows/"],
];

type Workflow = {
  file: string;
  prefix: string | string[];
  name: string;
  calls: string[];
};

/** Reads a workflow's name and nested calls, as written (quotes kept). */
export function parseWorkflow(
  file: string,
  prefix: string | string[],
  text: string,
): Workflow {
  const name = text.match(/^name:[ \t]*(.*)$/m)?.[1].trim() ?? "";
  const calls = [...text.matchAll(/^[ \t-]*workflowIdOrName:[ \t]*(.*)$/gm)]
    .map((m) => m[1].trim());
  return { file, prefix, name, calls };
}

const quoted = (v: string) => /^"[^"]+"$/.test(v) ? v.slice(1, -1) : null;

/** Every problem with the given workflows' names and nested calls. */
export function problems(workflows: Workflow[]): string[] {
  const out: string[] = [];
  const defined = new Set<string>();
  for (const w of workflows) {
    const n = quoted(w.name);
    if (n === null) out.push(`${w.file}: name ${w.name} is not double-quoted`);
    else if (![w.prefix].flat().some((p) => n.startsWith(p))) {
      out.push(
        `${w.file}: name ${n} does not start with ${
          [w.prefix].flat().join(" or ")
        }`,
      );
    } else if (defined.has(n)) {
      out.push(`${w.file}: name ${n} is defined twice`);
    } else defined.add(n);
  }
  for (const w of workflows) {
    for (const c of w.calls) {
      const n = quoted(c);
      if (n === null) {
        out.push(`${w.file}: workflowIdOrName ${c} is not double-quoted`);
      } else if (!defined.has(n)) {
        out.push(`${w.file}: workflowIdOrName ${n} names no workflow`);
      }
    }
  }
  return out;
}

async function load(): Promise<Workflow[]> {
  const out: Workflow[] = [];
  for (const [prefix, rel] of DIRS) {
    const dir = new URL(rel, import.meta.url);
    for await (const e of Deno.readDir(dir)) {
      if (!e.isFile || !e.name.endsWith(".yaml")) continue;
      out.push(
        parseWorkflow(
          `${rel}${e.name}`,
          prefix,
          await Deno.readTextFile(new URL(e.name, dir)),
        ),
      );
    }
  }
  return out;
}

Deno.test("workflow names: every workflow carries its package, every nested call resolves", async () => {
  const all = await load();
  for (const [prefix, rel] of DIRS) {
    if (all.filter((w) => w.prefix === prefix).length === 0) {
      throw new Error(`no workflows read from ${rel}`);
    }
  }
  const p = problems(all);
  if (p.length) throw new Error(p.join("\n"));
});

Deno.test("workflow names: a short, unquoted, foreign or unknown name is reported", () => {
  const ws = [
    parseWorkflow(
      "a.yaml",
      "@ehazlett/nox/",
      'name: "@ehazlett/nox/a"\nsteps:\n  - workflowIdOrName: "@ehazlett/nox/b"\n',
    ),
    parseWorkflow("b.yaml", "@ehazlett/nox/", "name: b\n"),
    parseWorkflow(
      "c.yaml",
      "@ehazlett/nox/",
      'name: "@ehazlett/network/overlay/c"\n',
    ),
    parseWorkflow(
      "d.yaml",
      "@ehazlett/nox/",
      'name: "@ehazlett/nox/d"\n    workflowIdOrName: "@ehazlett/nox/aX"\n    workflowIdOrName: @ehazlett/nox/a\n',
    ),
  ];
  const p = problems(ws).join("\n");
  for (
    const want of [
      "b.yaml: name b is not double-quoted",
      "does not start with @ehazlett/nox/",
      "@ehazlett/nox/aX names no workflow",
      "@ehazlett/nox/a is not double-quoted",
      "@ehazlett/nox/b names no workflow",
    ]
  ) {
    if (!p.includes(want)) throw new Error(`missing "${want}" in:\n${p}`);
  }
});

Deno.test("network-relink names each VM's bridges from its lease's bridge id, so hashed ids (x-<hash>) work", async () => {
  const text = await Deno.readTextFile(
    new URL("./workflows/network-relink.yaml", import.meta.url),
  );
  const id =
    "self.l.attributes.bridge.substring(3, size(self.l.attributes.bridge))";
  for (
    const want of [`from: \${{ "rz-" + ${id} }}`, `to: \${{ "ov-" + ${id} }}`]
  ) {
    if (!text.includes(want)) throw new Error(`missing ${want}`);
  }
  if (/(from|to): .*inputs\.network/.test(text)) {
    throw new Error("a bridge named from the network's name misses hashed ids");
  }
});
