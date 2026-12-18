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
  inputs: z.strictObject({ challenge: hash }),
});

export function verifyHistory(
  value: unknown,
  workflow: string,
  runId: string,
  challenge: string,
) {
  const r = run.parse(value);
  requireApply(
    r.id === runId && r.workflowId === workflow &&
      r.inputs.challenge === challenge,
    "wrong smoke history",
  );
  if (["pending", "queued", "running"].includes(r.status)) return null;
  requireApply(r.status === "succeeded", "smoke did not succeed");
  const measurement =
    run.extend({ jobs: z.tuple([job]) }).parse(value).jobs[0].steps[0];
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
    const result = verifyHistory(
      history,
      validation.workflowId,
      receipt.runId,
      challenge,
    );
    if (result) {
      const independent = z.strictObject({ digest: hash }).parse(
        await member.measure(),
      );
      requireApply(independent.digest === result.digest, "placement mismatch");
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error("smoke timed out");
}
