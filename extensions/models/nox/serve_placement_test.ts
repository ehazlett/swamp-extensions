/**
 * A step with `target: ""` runs on the serve, usually because it deletes vault
 * keys, which a worker can't (swamp-extens-23). Placement passes down: from a
 * workflow to its jobs, from a job to its steps, and from the step that calls
 * a nested workflow into that workflow. How an explicit "" meets an inherited
 * host has differed between swamp versions: on nox's serve a nested
 * delete-vm's `target: ""` forget ran on the host the caller passed down.
 * So the family never relies on it:
 *
 * - a serve step's job and workflow set no placement (target, labels,
 *   platform) and no affinity;
 * - a step that calls a workflow with a serve step in it, at any depth, sets
 *   no placement, nor do its job and workflow.
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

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
  "../pki/workflows/",
];

type Placed = {
  target?: string;
  labels?: Record<string, string>;
  platform?: string;
  affinity?: boolean;
};
type Step = Placed & {
  name: string;
  task: { type: string; workflowIdOrName?: string };
};
type Job = Placed & { name: string; steps: Step[] };
type Workflow = Placed & { name: string; jobs: Job[] };

async function workflows(): Promise<Map<string, Workflow & { file: string }>> {
  const out = new Map<string, Workflow & { file: string }>();
  for (const dir of DIRS) {
    const url = new URL(dir, import.meta.url);
    try {
      for await (const e of Deno.readDir(url)) {
        if (!e.isFile || !e.name.endsWith(".yaml")) continue;
        const wf = parse(
          await Deno.readTextFile(new URL(e.name, url)),
        ) as Workflow;
        if (wf?.name && wf.jobs) {
          out.set(wf.name, { ...wf, file: dir + e.name });
        }
      }
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  return out;
}

/** Placement this level sets ({} and "" count as none). */
const places = (p: Placed) =>
  (p.target !== undefined && p.target !== "") ||
  (p.labels !== undefined && Object.keys(p.labels).length > 0) ||
  (p.platform !== undefined && p.platform !== "");

const serveStep = (s: Step) => s.target === "" && !s.labels && !s.platform;

Deno.test('a serve step (target "") sits in a job and workflow with no placement or affinity', async () => {
  const bad: string[] = [];
  for (const wf of (await workflows()).values()) {
    for (const j of wf.jobs) {
      for (const s of j.steps) {
        if (!serveStep(s)) continue;
        if (places(wf)) bad.push(`${wf.file}: ${s.name} (workflow placement)`);
        if (places(j)) {
          bad.push(`${wf.file}: ${s.name} (job ${j.name} placement)`);
        }
        if (j.affinity) {
          bad.push(`${wf.file}: ${s.name} (job ${j.name} affinity)`);
        }
      }
    }
  }
  assertEquals(bad, []);
});

Deno.test("a workflow with a serve step is called only from unplaced steps", async () => {
  const all = await workflows();
  const memo = new Map<string, boolean>();
  const hasServe = (name: string, seen = new Set<string>()): boolean => {
    if (memo.has(name)) return memo.get(name)!;
    const wf = all.get(name);
    if (!wf || seen.has(name)) return false;
    seen.add(name);
    const r = wf.jobs.some((j) =>
      j.steps.some((s) =>
        serveStep(s) ||
        (s.task.type === "workflow" && !!s.task.workflowIdOrName &&
          hasServe(s.task.workflowIdOrName, seen))
      )
    );
    memo.set(name, r);
    return r;
  };
  const bad: string[] = [];
  let calls = 0;
  for (const wf of all.values()) {
    for (const j of wf.jobs) {
      for (const s of j.steps) {
        const callee = s.task.workflowIdOrName;
        if (s.task.type !== "workflow" || !callee || !hasServe(callee)) {
          continue;
        }
        calls++;
        for (
          const [lvl, p] of [["step", s], ["job", j], ["workflow", wf]] as const
        ) {
          if (places(p)) {
            bad.push(`${wf.file}: ${s.name} -> ${callee} (${lvl} placement)`);
          }
        }
      }
    }
  }
  assertEquals(bad, []);
  // delete-vm, rename-vm, image-delete, lb-delete and the e2e suites call them.
  if (calls < 10) throw new Error(`only ${calls} calls found`);
});
