/**
 * Every TypeScript file of the nox family belongs to one of the packages nox
 * splits into, and imports only files of its own package, of a package it
 * depends on, or of the shared host helpers (`extensions/models/_lib/host/`,
 * which every package bundles and which import only each other). The table
 * follows the target layout in swamp-extens-2. pki, volume/strata and vm have
 * their own directories; the rest still live in nox/ until they move too.
 */

import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

/** Paths relative to `extensions/models/`. */
const SHARED = "_lib/host/";

/** The directories the family's packages live in, each read whole. */
const PACKAGE_DIRS = ["nox/", "pki/", "volume/strata/", "vm/"];

type Package = { deps: string[]; files: string[] };

export const PACKAGES: Record<string, Package> = {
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
      "vm/_lib/disk.ts",
      "vm/_lib/dm.ts",
      "vm/_lib/fakeagent_testing.ts",
      "vm/_lib/guestgateway.ts",
      "vm/_lib/guestssh.ts",
      "vm/_lib/hostconfig.ts",
      "vm/_lib/hostwatch.ts",
      "vm/_lib/hostwatch_test.ts",
      "vm/_lib/install.ts",
      "vm/_lib/install_test.ts",
      "vm/_lib/ipam.ts",
      "vm/_lib/keysdue_test.ts",
      "vm/_lib/lib_test.ts",
      "vm/_lib/migrate.ts",
      "vm/_lib/migrate_test.ts",
      "vm/_lib/netunit.ts",
      "vm/_lib/noxagent.ts",
      "vm/_lib/noxagent_exec_test.ts",
      "vm/_lib/supervisor/mod.ts",
      "vm/_lib/supervisor/systemd.ts",
      "vm/_lib/supervisor/types.ts",
      "vm/_lib/vmstatus.ts",
      "vm/behaviors_test.ts",
      "vm/host_cpu_test.ts",
      "vm/image_test.ts",
      "vm/nested_workflow_test.ts",
    ],
  },
  gateway: {
    deps: ["pki"],
    files: [
      "nox/gateway.ts",
      "nox/gateway-routes.ts",
      "nox/gateway-domains.ts",
      "nox/_lib/gateway.ts",
      "nox/_lib/gateway_test.ts",
      "nox/_lib/domains.ts",
      "nox/_lib/domains_test.ts",
      "nox/_lib/edgeports.ts",
    ],
  },
  lb: {
    deps: ["gateway", "vm"],
    files: [
      "nox/load-balancer.ts",
      "nox/_lib/lb.ts",
      "nox/_lib/lb_test.ts",
      "nox/_lib/lb_metrics_test.ts",
    ],
  },
  nox: {
    deps: ["pki", "volume/strata", "vm", "gateway", "lb"],
    files: [
      "nox/enrollment.ts",
      "nox/behaviors_test.ts",
      "nox/workflow_names_test.ts",
      "nox/e2e_workflows_test.ts",
      "nox/relink_workflow_test.ts",
      "nox/stayed_host_workflow_test.ts",
      "nox/package_boundaries_test.ts",
      "nox/wrapper_workflow_test.ts",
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

Deno.test("package boundaries: a package in its own directory ships exactly its behaviors", async () => {
  const root = new URL("../", import.meta.url);
  for (const dir of PACKAGE_DIRS.filter((d) => d !== "nox/")) {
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
