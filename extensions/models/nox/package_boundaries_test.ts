/**
 * Every TypeScript file of the nox family belongs to one of the packages nox
 * splits into, and imports only files of its own package, of a package it
 * depends on, or of the shared host helpers (`extensions/models/_lib/host/`,
 * which every package bundles and which import only each other). The table
 * follows the target layout in swamp-extens-2: every package has its own
 * directory, and nox (the composition package) keeps only enrollment and the
 * tests across packages.
 */

import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

/** Paths relative to `extensions/models/`. */
const SHARED = "_lib/host/";

/** The directories the family's packages live in, each read whole. */
const PACKAGE_DIRS = [
  "nox/",
  "pki/",
  "volume/strata/",
  "vm/",
  "gateway/",
  "lb/",
  "e2e/",
];

type Package = { deps: string[]; files: string[] };

export const PACKAGES: Record<string, Package> = {
  e2e: {
    deps: ["vm", "volume/strata", "gateway", "lb", "pki", "nox"],
    files: ["e2e/testhost.ts", "e2e/testhost_test.ts", "e2e/workflows_test.ts"],
  },
  pki: {
    deps: [],
    files: [
      "pki/certificate.ts",
      "pki/certificate-authority.ts",
      "pki/acme-certificate.ts",
      "pki/pki_test.ts",
      "pki/certificate-authority_test.ts",
      "pki/certificate_test.ts",
      "pki/acme-certificate_test.ts",
      "pki/fake_testing.ts",
      "pki/delete_test.ts",
      "pki/_lib/pki.ts",
    ],
  },
  "volume/strata": {
    deps: [],
    files: [
      "volume/strata/volume-strata.ts",
      "volume/strata/volume-strata_test.ts",
      "volume/strata/_lib/strata.ts",
      "volume/strata/_lib/volumeprovider.ts",
    ],
  },
  vm: {
    deps: [],
    files: [
      "vm/cloud-hypervisor.ts",
      "vm/host.ts",
      "vm/image.ts",
      "vm/network.ts",
      "vm/ssh-key.ts",
      "vm/volume-local.ts",
      "vm/_lib/artifacts.ts",
      "vm/_lib/authkeys.ts",
      "vm/_lib/authkeys_test.ts",
      "vm/_lib/chapi.ts",
      "vm/_lib/cloudinit.ts",
      "vm/_lib/consoleagent.ts",
      "vm/_lib/context_testing.ts",
      "vm/_lib/disk.ts",
      "vm/_lib/dm.ts",
      "vm/_lib/fakeagent_testing.ts",
      "vm/_lib/guestssh.ts",
      "vm/_lib/helpers.ts",
      "vm/_lib/helpers_test.ts",
      "vm/_lib/hostconfig.ts",
      "vm/_lib/hostfiles_testing.ts",
      "vm/_lib/hostmove.ts",
      "vm/_lib/hostmove_test.ts",
      "vm/_lib/install.ts",
      "vm/_lib/install_test.ts",
      "vm/_lib/ipam.ts",
      "vm/_lib/keysdue_test.ts",
      "vm/_lib/lib_test.ts",
      "vm/_lib/migrate.ts",
      "vm/_lib/migrate_test.ts",
      "vm/_lib/movehost_testing.ts",
      "vm/_lib/netmove.ts",
      "vm/_lib/netmove_test.ts",
      "vm/_lib/netunit.ts",
      "vm/_lib/noxagent_exec_test.ts",
      "vm/_lib/noxagent_stage_test.ts",
      "vm/_lib/requirenew.ts",
      "vm/_lib/supervisor/mod.ts",
      "vm/_lib/supervisor/systemd.ts",
      "vm/_lib/supervisor/systemd_test.ts",
      "vm/_lib/supervisor/types.ts",
      "vm/_lib/vmstatus.ts",
      "vm/behaviors_test.ts",
      "vm/cloud-hypervisor_test.ts",
      "vm/host_test.ts",
      "vm/network_test.ts",
      "vm/ssh-key_test.ts",
      "vm/volume-local_test.ts",
      "vm/host_cpu_test.ts",
      "vm/image_test.ts",
      "vm/nested_workflow_test.ts",
      "vm/id_workflow_test.ts",
      "vm/forget_test.ts",
    ],
  },
  gateway: {
    deps: ["pki"],
    files: [
      "gateway/gateway.ts",
      "gateway/gateway-routes.ts",
      "gateway/gateway-domains.ts",
      "gateway/_lib/access.ts",
      "gateway/_lib/access_test.ts",
      "gateway/_lib/gateway.ts",
      "gateway/_lib/gateway_test.ts",
      "gateway/_lib/domains.ts",
      "gateway/_lib/domains_test.ts",
      "gateway/_lib/workflow_test.ts",
      "gateway/_lib/edgeports.ts",
      "gateway/_lib/reach.ts",
      "gateway/_lib/reach_test.ts",
    ],
  },
  lb: {
    deps: ["gateway", "vm", "pki"],
    files: [
      "lb/load-balancer.ts",
      "lb/behaviors_test.ts",
      "lb/_lib/lb.ts",
      "lb/_lib/lb_test.ts",
      "lb/_lib/lb_metrics_test.ts",
      "lb/_lib/guestgateway.ts",
      "lb/_lib/watch.ts",
      "lb/watch_test.ts",
      "lb/watch.ts",
      "lb/publish_guard_test.ts",
    ],
  },
  nox: {
    deps: ["pki", "volume/strata", "vm", "gateway", "lb"],
    files: [
      "nox/enrollment.ts",
      "nox/behaviors_test.ts",
      "nox/workflow_names_test.ts",
      "nox/check_hosts_workflow_test.ts",
      "nox/relink_workflow_test.ts",
      "nox/stayed_host_workflow_test.ts",
      "nox/package_boundaries_test.ts",
      "nox/require_new_workflow_test.ts",
      "nox/wrapper_workflow_test.ts",
      "nox/vault_names_test.ts",
      "nox/local_target_test.ts",
      "nox/serve_placement_test.ts",
    ],
  },
};

/** The relative modules a file imports (static, re-exported or dynamic), as written. */
export function importsOf(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;
  for (const m of text.matchAll(re)) out.add(m[1]);
  return [...out];
}

/** `dir/../x/./y` → `x/y`, for paths relative to `extensions/models/`. */
export function resolve(from: string, spec: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const p of spec.split("/")) {
    if (p === "..") parts.pop();
    else if (p !== ".") parts.push(p);
  }
  return parts.join("/");
}

/** Every file's package problem and every import across the boundaries. */
export function crossings(
  files: Map<string, string[]>,
  packages: Record<string, Package>,
): string[] {
  const owner = new Map<string, string>();
  const out: string[] = [];
  for (const [name, p] of Object.entries(packages)) {
    for (const d of p.deps) {
      if (!packages[d]) out.push(`${name}: depends on unknown package ${d}`);
    }
    for (const f of p.files) {
      if (owner.has(f)) {
        out.push(`${f}: listed in ${owner.get(f)} and ${name}`);
      } else owner.set(f, name);
    }
  }
  const pkgOf = (f: string) => f.startsWith(SHARED) ? "shared" : owner.get(f);
  for (const f of owner.keys()) {
    if (!files.has(f)) out.push(`${f}: listed, but there is no such file`);
  }
  for (const [f, specs] of files) {
    const mine = pkgOf(f);
    if (!mine) {
      out.push(`${f}: in no package (add it to PACKAGES)`);
      continue;
    }
    const allowed = new Set(
      mine === "shared" ? ["shared"] : [mine, "shared", ...packages[mine].deps],
    );
    for (const s of specs) {
      const t = resolve(f, s);
      const theirs = pkgOf(t);
      if (!theirs || !allowed.has(theirs)) {
        out.push(`${f} (${mine}) imports ${t} (${theirs ?? "no package"})`);
      }
    }
  }
  return out.sort();
}

async function walk(
  root: URL,
  rel: string,
  out: Map<string, string[]>,
): Promise<void> {
  for await (const e of Deno.readDir(new URL(rel, root))) {
    const path = `${rel}${e.name}`;
    if (e.isDirectory) await walk(root, `${path}/`, out);
    else if (e.isFile && e.name.endsWith(".ts")) {
      out.set(path, importsOf(await Deno.readTextFile(new URL(path, root))));
    }
  }
}

Deno.test("package boundaries: every file is in a package and imports only its own, its dependencies' and the shared helpers", async () => {
  const root = new URL("../", import.meta.url);
  const files = new Map<string, string[]>();
  for (const dir of PACKAGE_DIRS) await walk(root, dir, files);
  await walk(root, SHARED, files);
  if (![...files.keys()].some((f) => f.startsWith(SHARED))) {
    throw new Error(`no files read from ${SHARED}`);
  }
  const p = crossings(files, PACKAGES);
  if (p.length) throw new Error(p.join("\n"));
});

Deno.test("package boundaries: every package ships exactly its behaviors (nox only enrollment)", async () => {
  const root = new URL("../", import.meta.url);
  for (const dir of PACKAGE_DIRS) {
    const name = dir.slice(0, -1);
    const want = PACKAGES[name].files
      .filter((f) => f.startsWith(dir))
      .map((f) => f.slice(dir.length))
      .filter((f) => !f.includes("/") && !/_test(ing)?\.ts$/.test(f))
      .sort();
    const manifest = parse(
      await Deno.readTextFile(new URL(`${dir}manifest.yaml`, root)),
    ) as { name: string; behaviors: string[] };
    assertEquals(manifest.name, `@ehazlett/${name}`);
    assertEquals([...manifest.behaviors].sort(), want, dir);
  }
});

/** The packages whose workflows are checked, the family's and overlay. */
const MANIFEST_DIRS = [...PACKAGE_DIRS, "network/overlay/"];

type Manifest = {
  name: string;
  behaviors: string[];
  workflows?: string[];
  dependencies?: string[];
};

/** The type a behavior file defines (`type: "…"`, or a constant it names). */
export function typeOf(text: string): string | null {
  const t = text.match(/^ {2}type: (?:"([^"]+)"|([A-Z_]+)),$/m);
  if (!t) return null;
  if (t[1]) return t[1];
  return text.match(new RegExp(`const ${t[2]} = "([^"]+)"`))?.[1] ?? null;
}

/** The workflows and behavior types a workflow calls, as written. */
export function callsOf(text: string): string[] {
  const re = /^[ \t-]*(?:workflowIdOrName|behaviorType):[ \t]*"([^"]+)"/gm;
  return [...new Set([...text.matchAll(re)].map((m) => m[1]))];
}

/** Every call from a package's workflows to a package it doesn't depend on. */
export function undeclared(
  manifests: Map<string, Manifest>,
  owner: Map<string, string>,
  calls: Map<string, { file: string; calls: string[] }[]>,
): string[] {
  const out: string[] = [];
  for (const [pkg, m] of manifests) {
    const allowed = new Set([pkg, ...(m.dependencies ?? [])]);
    for (const { file, calls: cs } of calls.get(pkg) ?? []) {
      for (const c of cs) {
        const theirs = owner.get(c);
        if (!theirs) {
          if (c.startsWith("@ehazlett/")) {
            out.push(`${file}: ${c} is defined by no package`);
          }
        } else if (!allowed.has(theirs)) {
          out.push(
            `${file} (${pkg}) calls ${c} of ${theirs}, not a dependency`,
          );
        }
      }
    }
  }
  return out.sort();
}

Deno.test("package boundaries: a package's workflows call only its own and its dependencies' workflows and types; its manifest lists what its code imports", async () => {
  const root = new URL("../", import.meta.url);
  const manifests = new Map<string, Manifest>();
  const owner = new Map<string, string>();
  const calls = new Map<string, { file: string; calls: string[] }[]>();
  for (const dir of MANIFEST_DIRS) {
    const m = parse(
      await Deno.readTextFile(new URL(`${dir}manifest.yaml`, root)),
    ) as Manifest;
    manifests.set(m.name, m);
    for (const b of m.behaviors) {
      const t = typeOf(await Deno.readTextFile(new URL(`${dir}${b}`, root)));
      if (!t) throw new Error(`${dir}${b}: no type found`);
      owner.set(t, m.name);
    }
    const mine: { file: string; calls: string[] }[] = [];
    for (const w of m.workflows ?? []) {
      const text = await Deno.readTextFile(new URL(`${dir}${w}`, root));
      const name = text.match(/^name:[ \t]*"([^"]+)"/m)?.[1];
      if (!name) throw new Error(`${dir}${w}: no name`);
      owner.set(name, m.name);
      mine.push({ file: `${dir}${w}`, calls: callsOf(text) });
    }
    calls.set(m.name, mine);
  }
  const p = undeclared(manifests, owner, calls);
  for (const [name, pkg] of Object.entries(PACKAGES)) {
    const deps = manifests.get(`@ehazlett/${name}`)?.dependencies ?? [];
    for (const d of pkg.deps) {
      if (!deps.includes(`@ehazlett/${d}`)) {
        p.push(`@ehazlett/${name}: imports ${d}, not in its dependencies`);
      }
    }
  }
  if (p.length) throw new Error(p.join("\n"));
});

Deno.test("package boundaries: a workflow call to a package that isn't a dependency is reported", () => {
  const manifests = new Map<string, Manifest>([
    ["@x/a", { name: "@x/a", behaviors: [], dependencies: [] }],
    ["@x/b", { name: "@x/b", behaviors: [], dependencies: ["@x/a"] }],
  ]);
  const owner = new Map([["@x/a/w", "@x/a"], ["@x/b/t", "@x/b"]]);
  const calls = new Map([
    ["@x/a", [{ file: "a.yaml", calls: ["@x/b/t", "@ehazlett/gone"] }]],
    ["@x/b", [{ file: "b.yaml", calls: ["@x/a/w", "@x/b/t", "@zts/ext"] }]],
  ]);
  assertEquals(undeclared(manifests, owner, calls), [
    "a.yaml (@x/a) calls @x/b/t of @x/b, not a dependency",
    "a.yaml: @ehazlett/gone is defined by no package",
  ]);
  assertEquals(
    typeOf('const M = "@x/m";\nexport const behavior = {\n  type: M,\n};'),
    "@x/m",
  );
  assertEquals(
    callsOf('    - workflowIdOrName: "@x/a/w"\n      behaviorType: "@x/b/t"\n'),
    ["@x/a/w", "@x/b/t"],
  );
});

Deno.test("package boundaries: an upward, sideways, shared-to-package or unowned import is reported", () => {
  const pkgs: Record<string, Package> = {
    a: { deps: [], files: ["x/a.ts", "x/_lib/a.ts"] },
    b: { deps: ["a"], files: ["x/b.ts"] },
    c: { deps: [], files: ["x/c.ts"] },
  };
  const files = new Map<string, string[]>([
    ["x/a.ts", ["./_lib/a.ts", "../_lib/host/exec.ts", "./b.ts"]],
    ["x/_lib/a.ts", []],
    ["x/b.ts", ["./_lib/a.ts", "./c.ts"]],
    ["x/c.ts", []],
    ["x/d.ts", []],
    ["_lib/host/exec.ts", ["../../x/c.ts", "./paths.ts"]],
    ["_lib/host/paths.ts", []],
  ]);
  const p = crossings(files, pkgs).join("\n");
  for (
    const want of [
      "x/a.ts (a) imports x/b.ts (b)",
      "x/b.ts (b) imports x/c.ts (c)",
      "x/d.ts: in no package",
      "_lib/host/exec.ts (shared) imports x/c.ts (c)",
    ]
  ) {
    if (!p.includes(want)) throw new Error(`missing "${want}" in:\n${p}`);
  }
  for (
    const ok of [
      "x/_lib/a.ts (a)",
      "paths.ts (shared)",
      "(a) imports _lib/host",
    ]
  ) {
    if (p.includes(ok)) throw new Error(`"${ok}" reported in:\n${p}`);
  }
});

Deno.test("package boundaries: static, re-exported and dynamic imports are all read", () => {
  // Spelled apart so this file's own scan doesn't read them as imports.
  const [from, imp] = ["fr" + "om", "imp" + "ort"];
  const got = importsOf(
    `${imp} { a } ${from} "./a.ts";\nexport { b } ${from} "../b.ts";\n` +
      `${imp} "./c.ts";\nconst d = await ${imp}("./d.ts");\n` +
      `${imp} { z } ${from} "npm:zod@4";\n`,
  ).sort();
  const want = ["../b.ts", "./a.ts", "./c.ts", "./d.ts"];
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`got ${got}`);
  }
});

Deno.test("package boundaries: vm's sources name no lb or overlay types (vm stands alone)", async () => {
  const root = new URL("../", import.meta.url);
  const files = new Map<string, string[]>();
  await walk(root, "vm/", files);
  const hits: string[] = [];
  for (const f of files.keys()) {
    const text = await Deno.readTextFile(new URL(f, root));
    for (const t of ["@ehazlett/lb", "@ehazlett/network/overlay"]) {
      if (text.includes(t)) hits.push(`${f}: ${t}`);
    }
  }
  assertEquals(hits, []);
});
