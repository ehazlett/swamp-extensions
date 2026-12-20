import { z } from "npm:zod@4";
import { type boundMember } from "../serve/serve.ts";
import { hash, id, measureBehavior, smokeWorkflow } from "../serve/state.ts";
import { requireApply } from "./state.ts";
const local = {
  worker: z.never().optional(),
  workerId: z.never().optional(),
  workerName: z.never().optional(),
  target: z.never().optional(),
  placement: z.never().optional(),
  remote: z.never().optional(),
  outputsPartial: z.literal(false).optional(),
};
const proof = z.strictObject({ marker: hash, digest: hash });
const artifact = z.object({ tags: z.looseObject({ type: z.string() }) })
  .passthrough();
const step = z.object({
  ...local,
  name: z.literal("measure"),
  status: z.literal("succeeded"),
  // A local `workflow history get` has the step's outputs. Through a serve
  // it has none: the proof is then the data resource's attributes, which
  // the serve adds for a reader of that data.
  outputs: proof.optional(),
  dataArtifacts: z.array(artifact).optional(),
});
const job = z.object({
  ...local,
  name: z.literal("main"),
  status: z.literal("succeeded"),
  steps: z.tuple([step]),
});
const run = z.object({
  ...local,
  id,
  workflowId: id,
  workflowName: z.literal(smokeWorkflow),
  status: z.string(),
  // The smoke's labels input: empty or absent for a local run.
  inputs: z.strictObject({
    challenge: hash,
    pool: z.string().optional(),
  }),
});

/**
 * A placed smoke's step. The pinned swamp's history names no worker for a
 * remote step: the proof of placement is the run's `pool` input, which the
 * verifier holds to the placement, on a serve that runs remote-only (serve's
 * `confirm` holds the Hub's fingerprint to it), where swamp refuses a step
 * that no worker with that label takes. Worker fields a later swamp adds are
 * allowed here only.
 */
const placedStep = step.extend({
  worker: z.string().min(1).optional(),
  workerId: z.string().min(1).optional(),
  workerName: z.string().min(1).optional(),
  target: z.unknown().optional(),
  placement: z.unknown().optional(),
  remote: z.unknown().optional(),
});
const placedJob = job.extend({ steps: z.tuple([placedStep]) });

export function verifyHistory(
  value: unknown,
  workflow: string,
  runId: string,
  challenge: string,
  /** The smoke's placement labels, or null: run on the member itself. */
  placement: Record<string, string> | null = null,
) {
  const r = run.parse(value);
  const same = (a: Record<string, string>, b: Record<string, string>) =>
    JSON.stringify(Object.entries(a).sort()) ===
      JSON.stringify(Object.entries(b).sort());
  requireApply(
    r.id === runId && r.workflowId === workflow &&
      r.inputs.challenge === challenge &&
      same(
        r.inputs.pool === undefined ? {} : { pool: r.inputs.pool },
        placement ?? {},
      ),
    "wrong smoke history",
  );
  if (["pending", "queued", "running"].includes(r.status)) return null;
  requireApply(r.status === "succeeded", "smoke did not succeed");
  const measurement = run.extend({
    jobs: z.tuple([placement ? placedJob : job]),
  }).parse(value).jobs[0].steps[0];
  requireApply(
    measurement.outputs !== undefined ||
      measurement.dataArtifacts !== undefined,
    "missing proof",
  );
  let output = measurement.outputs;
  if (output) requireApply(output.marker === challenge, "marker mismatch");
  if (measurement.dataArtifacts !== undefined) {
    const resources = measurement.dataArtifacts.filter((a) =>
      a.tags.type !== "report"
    );
    requireApply(resources.length === 1, "missing or duplicate proof");
    const result = z.object({
      name: z.literal("measurement"),
      attributes: proof,
      attributesOmitted: z.literal(false).optional(),
      tags: z.object({
        type: z.literal("resource"),
        workflowRunId: z.literal(runId),
        workflowId: z.literal(workflow),
        workflow: z.literal(smokeWorkflow),
        job: z.literal("main"),
        step: z.literal("measure"),
        modelName: z.literal(measureBehavior),
        specName: z.literal("proof"),
      }),
    }).parse(resources[0]);
    requireApply(result.attributes.marker === challenge, "marker mismatch");
    requireApply(
      !output || result.attributes.digest === output.digest,
      "conflicting proof",
    );
    output = result.attributes;
  }
  return output!;
}
export const MAX_HISTORY_POLLS = 12;
export async function executeSmoke(
  member: ReturnType<typeof boundMember>,
  challenge: string,
  saveRun: (id: string) => Promise<void>,
) {
  const name = z.literal(smokeWorkflow);
  const validation = z.object({
    workflowId: id,
    workflowName: name,
    passed: z.literal(true),
    validations: z.array(z.object({ passed: z.literal(true) })).min(1),
  }).parse(await member.validate());
  const receipt = z.object({
    runId: id,
    workflowName: name,
    detached: z.literal(true),
  }).parse(await member.submit(challenge));
  await saveRun(receipt.runId);
  // Every read of the history is four SSH calls, and swamp allows 100 calls
  // in one method: bound the polls as well as the time.
  const until = performance.now() + 45000;
  for (
    let delay = 100, polls = 0;
    performance.now() < until && polls < MAX_HISTORY_POLLS;
    delay = Math.min(4000, delay * 2), polls++
  ) {
    const history = await member.history(receipt.runId);
    const placement = member.placement();
    const result = verifyHistory(
      history,
      validation.workflowId,
      receipt.runId,
      challenge,
      placement,
    );
    if (result) {
      // A local smoke measured the member: measured again here, it has to
      // match. A placed one measured a worker of its pool.
      if (!placement) {
        const independent = z.strictObject({ digest: hash }).parse(
          await member.measure(),
        );
        requireApply(
          independent.digest === result.digest,
          "placement mismatch",
        );
      }
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error("smoke timed out");
}
