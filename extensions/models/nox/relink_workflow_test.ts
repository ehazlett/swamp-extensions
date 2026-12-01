/**
 * network-relink must report a failed member or VM as a failed run, and must
 * not touch leases or VM specs after a member failed: a VM would then name a
 * bridge its host may not have. Swamp runs every forEach iteration either way,
 * but `allowFailure` hides the failure (the job and run report succeeded and
 * the jobs that need it to succeed run anyway), so the workflow must not use
 * it, and leases and vms must need the job before them to succeed.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";

const text = await Deno.readTextFile(
  new URL("./workflows/network-relink.yaml", import.meta.url),
);

/** Each job's YAML, by name (jobs are `  - name: <job>` at two spaces). */
function jobs(yaml: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = yaml.split(/^ {2}- name: /m).slice(1);
  for (const p of parts) out.set(p.split("\n")[0].trim(), p);
  return out;
}

Deno.test("network-relink: no step hides its failure with allowFailure", () => {
  const lines = text.split("\n").filter((l) =>
    /^\s*allowFailure:/.test(l) && !/^\s*#/.test(l)
  );
  assertEquals(lines, []);
});

Deno.test("network-relink: leases need every member applied, vms need the leases relinked", () => {
  const j = jobs(text);
  assertEquals([...j.keys()], ["members", "leases", "vms"]);
  const needs = (job: string, on: string) =>
    new RegExp(
      `dependsOn:\\s*\\n\\s*- job: ${on}\\s*\\n\\s*condition: \\{ type: succeeded \\}`,
    ).test(j.get(job) ?? "");
  assert(needs("leases", "members"), j.get("leases"));
  assert(needs("vms", "leases"), j.get("vms"));
});
