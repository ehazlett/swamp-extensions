/**
 * Test support for packages that ship hostcap capability definitions: expand a
 * hostcap invocation into the command hostcap would run, so a test can route
 * it through the same fake host as the sudo path and prove the definition and
 * the code agree. Imported only by tests; never bundled.
 *
 * @module
 */
import { HOSTCAP, type Runner } from "./privilege.ts";

/** One capability definition, in hostcap's policy format. */
export type CapabilityDef = {
  description?: string;
  run: string[];
  args?: Record<string, { pattern?: string; oneOf?: string[]; list?: boolean }>;
  env?: Record<string, string>;
};

/** A package's `capabilities.json`. */
export type CapabilityFile = { capabilities: Record<string, CapabilityDef> };

const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/**
 * The argv hostcap would run for `<capability> name=value...`, checking each
 * value as hostcap does. Throws where hostcap would refuse.
 */
export function expandCapability(
  defs: CapabilityFile,
  argv: string[],
): string[] {
  const [name, ...pairs] = argv;
  const def = defs.capabilities[name];
  if (!def) throw new Error(`no capability ${name} in capabilities.json`);
  const values: Record<string, string[]> = {};
  for (const kv of pairs) {
    const at = kv.indexOf("=");
    const [k, v] = [kv.slice(0, at), kv.slice(at + 1)];
    const spec = def.args?.[k];
    if (at < 0 || !spec) throw new Error(`${name}: unknown argument ${kv}`);
    const fits = spec.pattern !== undefined
      ? new RegExp(`^(?:${spec.pattern})$`).test(v)
      : (spec.oneOf ?? []).includes(v);
    if (!fits || v === "" || v.startsWith("-") || /[\0\n\r]/.test(v)) {
      throw new Error(`${name}: argument ${k}=${v} refused`);
    }
    if (values[k] && !spec.list) throw new Error(`${name}: ${k} repeated`);
    (values[k] ??= []).push(v);
  }
  for (const k of Object.keys(def.args ?? {})) {
    if (!values[k]) throw new Error(`${name}: missing argument ${k}`);
  }
  return def.run.flatMap((elem) => {
    const list = /^\{(\w+)\.\.\.\}$/.exec(elem);
    if (list) return values[list[1]];
    return [elem.replace(/\{(\w+)\}/g, (_, k: string) => values[k][0])];
  });
}

/** Structural checks hostcap applies to every definition, for a package test. */
export function assertWellFormed(defs: CapabilityFile): void {
  for (const [name, def] of Object.entries(defs.capabilities)) {
    if (!NAME.test(name)) throw new Error(`capability name ${name}`);
    const prog = def.run[0];
    if (!prog?.startsWith("/") || prog.includes("{")) {
      throw new Error(`${name}: run[0] must be an absolute path`);
    }
    const used = new Set(
      def.run.slice(1).flatMap((e) =>
        [...e.matchAll(/\{(\w+)(?:\.\.\.)?\}/g)].map((m) => m[1])
      ),
    );
    for (const arg of Object.keys(def.args ?? {})) {
      if (!used.has(arg)) throw new Error(`${name}: ${arg} unused`);
    }
    for (const arg of used) {
      if (!def.args?.[arg]) throw new Error(`${name}: ${arg} undeclared`);
    }
  }
}

/**
 * Wrap a fake runner so a host grants `granted` through hostcap: `stat` sees a
 * root-owned helper, `--list` answers, and each capability run is expanded and
 * handed to `inner` as the command hostcap would execute. `calls` records the
 * hostcap invocations as made.
 */
export function withHostcap(
  inner: Runner,
  defs: CapabilityFile,
  granted: string[],
  calls: string[] = [],
): Runner {
  const dir = HOSTCAP.slice(0, HOSTCAP.lastIndexOf("/"));
  return (cmd, args, timeoutMs, opts) => {
    if (cmd === "stat" && [HOSTCAP, dir].includes(args.at(-1)!)) {
      return Promise.resolve({ code: 0, stdout: "0 755\n", stderr: "" });
    }
    if (
      cmd === "sudo" && args[0] === "-n" && args[1] === "--" &&
      args[2] === HOSTCAP
    ) {
      calls.push([cmd, ...args].join(" "));
      if (args[3] === "--list") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            capabilities: granted.map((name) => ({ name })),
          }),
          stderr: "",
        });
      }
      const argv = expandCapability(defs, args.slice(3));
      return inner(argv[0], argv.slice(1), timeoutMs, opts);
    }
    return inner(cmd, args, timeoutMs, opts);
  };
}
