/**
 * A deleted or renamed VM's console key leaves the vault: forgetVm on the
 * serve deletes the key each consoleKey version names (and vault-rename's copy
 * in the other vault); on a worker, whose vault service has no delete, the
 * record stays for forget, which the workflows run on the serve.
 */

import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { behavior, forgetVm } from "./cloud-hypervisor.ts";
import { behavior as image } from "./image.ts";

const VM = "@ehazlett/vm/cloud-hypervisor";
const ref = (vault: string, key: string) =>
  `\${{ vault.get('${vault}', '${key}') }}`;

/** Stored records and vault keys, as swamp keeps them. */
function world(name: string) {
  const records = new Map<string, Record<string, unknown>[]>([
    ["vm", [{ name: "vm", attributes: { name } }]],
    ["keys", [{ name: "keys", attributes: { keys: [] } }]],
    ["migration", [{
      name: "migration",
      attributes: { token: ref("vm-keys", `${name}-incoming`) },
    }]],
    ["consoleKey", [
      // Before the rename: the record names nox-vm-keys, the script copied it to vm-keys.
      {
        name: "consoleKey",
        attributes: { privateKey: ref("nox-vm-keys", `${name}-create`) },
      },
      {
        name: "consoleKey",
        attributes: { privateKey: ref("vm-keys", `${name}-renameFrom`) },
      },
    ]],
  ]);
  const vault = new Set([
    `nox-vm-keys/${name}-create`,
    `vm-keys/${name}-create`,
    `vm-keys/${name}-renameFrom`,
    `vm-keys/${name}-incoming`,
    `vm-keys/other-vm-create`,
  ]);
  const queries: string[] = [];
  const ctx = {
    definition: { name },
    logger: { info: () => {}, warning: () => {} },
    readResource: (r: string) =>
      Promise.resolve(
        records.get(r)?.at(-1)?.attributes as Record<string, unknown> ?? null,
      ),
    deleteResource: (r: string) => {
      if (!records.delete(r)) return Promise.reject(new Error(`no ${r}`));
      return Promise.resolve();
    },
    queryData: (q: string) => {
      queries.push(q);
      const n = /\bname == "([^"]+)"/.exec(q)![1];
      assert(
        q.includes(`modelType == "${VM}"`) &&
          q.includes(`modelName == "${name}"`),
      );
      assert(q.includes("version > 0"), "every version, not just the latest");
      return Promise.resolve(records.get(n) ?? []);
    },
    vaultService: {
      delete: (v: string, k: string) => {
        if (!vault.delete(`${v}/${k}`)) {
          const e = new Error(`Secret '${k}' not found in vault '${v}'`);
          e.name = "SecretNotFoundError";
          return Promise.reject(e);
        }
        return Promise.resolve();
      },
    } as { delete?: (v: string, k: string) => Promise<void> },
  };
  return { records, vault, queries, ctx };
}

Deno.test("forgetVm on the serve: every version's console key leaves both vaults, with the VM's data", async () => {
  const w = world("web01");
  w.records.delete("vm"); // delete removed it first
  assertEquals(await forgetVm(w.ctx), true);
  assertEquals([...w.records.keys()], []);
  assertEquals([...w.vault], ["vm-keys/other-vm-create"]);
  // Again: nothing left, nothing fails.
  assertEquals(await forgetVm(w.ctx), true);
});

Deno.test("forgetVm on a worker: the consoleKey and migration records stay, for forget on the serve", async () => {
  const w = world("web01");
  w.ctx.vaultService = {}; // a worker's: no delete
  assertEquals(await forgetVm(w.ctx), false);
  assertEquals([...w.records.keys()], ["migration", "consoleKey"]);
  assertEquals(w.vault.size, 5);
});

Deno.test("forget refuses while the VM is still here, and on a worker; then forgets the key", async () => {
  const forget = behavior.methods.forget.execute;
  const w = world("web01");
  // deno-lint-ignore no-explicit-any
  const ctx = w.ctx as any;
  await assertRejects(() => forget({}, ctx), Error, "still here");
  w.records.delete("vm");
  const vs = w.ctx.vaultService;
  w.ctx.vaultService = {};
  await assertRejects(() => forget({}, ctx), Error, "only the serve");
  assertEquals(w.vault.size, 5);
  w.ctx.vaultService = vs;
  await forget({}, ctx);
  assertEquals([...w.records.keys()], []);
  assertEquals([...w.vault], ["vm-keys/other-vm-create"]);
});

Deno.test("forget leaves the data when a vault error isn't a missing key, so it can run again", async () => {
  const w = world("web01");
  w.records.delete("vm");
  w.ctx.vaultService = {
    delete: () => Promise.reject(new Error("vault 'vm-keys' is locked")),
  };
  await assertRejects(() => forgetVm(w.ctx), Error, "locked");
  assert(w.records.has("migration"));
  assert(w.records.has("consoleKey"));
});

type Step = {
  name: string;
  target?: string;
  guard?: string;
  dependsOn?: { step: string }[];
  task: { behaviorType?: string; methodName?: string };
};
type Job = {
  name: string;
  target?: string;
  affinity?: boolean;
  dependsOn?: { job: string }[];
  steps: Step[];
};
type Wf = { vaults?: string[]; target?: string; jobs: Job[] };
const load = async (p: string) =>
  parse(await Deno.readTextFile(new URL(p, import.meta.url))) as Wf;
const steps = (wf: Wf) => wf.jobs.flatMap((j) => j.steps);

Deno.test("delete-vm and rename-vm forget the console key on the serve, after the VM goes, with the vaults allowed", async () => {
  for (
    const [file, after] of [
      ["./workflows/delete-vm.yaml", "delete"],
      ["./workflows/rename-vm.yaml", "renameCleanup"],
      ["../nox/workflows/rename-vm.yaml", "renameCleanup"],
    ]
  ) {
    const wf = await load(file);
    const all = steps(wf);
    const jobOf = (s: Step) => wf.jobs.find((j) => j.steps.includes(s))!;
    const gone = all.find((s) =>
      s.task.behaviorType === VM && s.task.methodName === after
    )!;
    const f = all.filter((s) =>
      s.task.behaviorType === VM && s.task.methodName === "forget"
    );
    assertEquals(f.length, 1, file);
    assertEquals(f[0].target, "", `${file}: a worker can't delete vault keys`);
    // Its own job, with nothing placing it on a host (see
    // nox/serve_placement_test.ts), after the job that removed the VM.
    const job = jobOf(f[0]);
    assertEquals(job.steps.length, 1, file);
    assertEquals(wf.target, undefined, `${file}: workflow placement`);
    assertEquals(job.target, undefined, `${file}: job placement`);
    assertEquals(job.affinity, undefined, `${file}: job affinity`);
    assertEquals(job.dependsOn?.map((d) => d.job), [jobOf(gone).name], file);
    assertEquals(f[0].dependsOn, undefined, file);
    assertEquals(f[0].guard, gone.guard, file);
    for (const v of ["vm-keys", "nox-vm-keys"]) {
      assert(wf.vaults?.includes(v), `${file}: vaults lacks ${v}`);
    }
  }
});

Deno.test("image transfer cleanup requires deletion and only removes the token field's vault key", async () => {
  const cleanup = image.methods.forgetTransfer.execute;
  const w = world("base");
  w.records.set("image", [{ attributes: {} }]);
  w.records.set("transfer", [{
    attributes: {
      token: ref("vm-keys", "base-incoming"),
      export: { source: ref("vm-keys", "other-vm-create") },
    },
  }]);
  const ctx = {
    ...w.ctx,
    queryData: (q: string) => {
      assert(
        q.includes('modelType == "@ehazlett/vm/image"') &&
          q.includes('name == "transfer"'),
      );
      return Promise.resolve(w.records.get("transfer") ?? []);
    },
  };
  await assertRejects(() => cleanup({}, ctx), Error, "Delete the image");
  w.records.delete("image");
  await assertRejects(
    () => cleanup({}, { ...ctx, vaultService: {} }),
    Error,
    "on the serve",
  );
  await cleanup({}, ctx);
  assert(!w.records.has("transfer"));
  assert(!w.vault.has("vm-keys/base-incoming"));
  assert(w.vault.has("vm-keys/other-vm-create"));
  await cleanup({}, ctx);
});
