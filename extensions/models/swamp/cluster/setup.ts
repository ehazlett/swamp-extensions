import { z } from "npm:zod@4";
import { initializeSimulation as initNox } from "../../provider/nox/nox.ts";
import { withState } from "../../provider/nox/state.ts";
import { bytes, digest, hash, release } from "../serve/state.ts";
import { type ClusterPlan, withValidatedCluster } from "./validation.ts";
import {
  checksum,
  privateBytes,
  read,
  Refusal,
  requireApply,
  save,
  write,
} from "./state.ts";

const origin = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/).refine(
  (v) => new URL(v).origin === v,
);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const config = z.strictObject({
  hub: origin,
  hubName: name,
  member: name,
  policy: z.strictObject({
    simulation: z.literal(true),
    globalExclusion: z.literal(true),
    freshInventory: z.literal(true),
    immutableIdentity: z.literal(true),
    worker: name,
    keyId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    deadlineMs: z.int().min(50).max(120000),
  }),
  serviceRevision: hash,
  workflowHash: hash,
  behaviorHash: hash,
});
export type Controller = z.infer<typeof config> & {
  plan: ClusterPlan;
  nox: string;
  scope: string;
  root: string;
};
type Setup = z.infer<typeof config> & { desired: unknown; operator: unknown };
export const archive = () => bytes("compressed test payload");
export async function pins() {
  const binary = bytes("simulated executable");
  return {
    version: release.version,
    archiveSize: archive().length,
    archive: await digest(archive()),
    binarySize: binary.length,
    binary: await digest(binary),
  };
}
async function validated<T>(
  desired: unknown,
  operator: unknown,
  supplied: ClusterPlan | undefined,
  fn: Parameters<typeof withValidatedCluster<T>>[3],
) {
  let valid = false;
  try {
    return await withValidatedCluster(
      desired,
      operator,
      supplied,
      (plan, target) => {
        valid = true;
        requireApply(
          plan.resolvedVersion === release.version,
          "unsupported pinned version",
        );
        requireApply(
          origin.safeParse(target.baseUrl).success,
          "loopback Nox required",
        );
        return fn(plan, target);
      },
    );
  } catch (e) {
    if (!valid) {
      throw new Refusal(e instanceof Error ? e.message : "invalid input");
    }
    throw e;
  }
}
export async function initializeSimulation(
  root: string,
  input: Setup,
  payloads: { workflow: Uint8Array; behavior: Uint8Array },
) {
  const { desired, operator, ...options } = structuredClone(input);
  const c = config.parse(options);
  const { workflow, behavior } = structuredClone(payloads);
  requireApply(
    root.startsWith("/") && await digest(workflow) === c.workflowHash &&
      await digest(behavior) === c.behaviorHash,
    "invalid simulation setup",
  );
  await validated(desired, operator, undefined, async (plan, target) => {
    requireApply(c.hub !== target.baseUrl, "conflicting endpoints");
    await Deno.mkdir(root, { mode: 0o700 });
    await write(root + "/lock", bytes(""));
    for (
      const [key, value] of Object.entries({ desired, operator, config: c })
    ) {
      await write(root + "/" + key + ".json", bytes(JSON.stringify(value)));
    }
    await write(root + "/workflow", workflow);
    await write(root + "/behavior", behavior);
    await initNox(root + "/nox", { plan, target, policy: c.policy });
    await save(root, {
      version: 1,
      scope: await checksum([plan.digest, c]),
      attempt: null,
      owner: null,
      binding: null,
      noxRunId: null,
      memberId: null,
      initialization: "new",
      challenge: null,
    });
  });
}
export async function current(
  root: string,
  scope: string,
  supplied?: ClusterPlan,
): Promise<Controller> {
  const c = config.parse(await read(root + "/config.json"));
  return await validated(
    await read(root + "/desired.json"),
    await read(root + "/operator.json"),
    supplied,
    async (plan, target) => {
      requireApply(
        scope === await checksum([plan.digest, c]),
        "stale configuration",
      );
      for (const key of ["workflow", "behavior"] as const) {
        requireApply(
          await digest(await privateBytes(root + "/" + key)) ===
            (key === "workflow" ? c.workflowHash : c.behaviorHash),
          "payload changed",
        );
      }
      await withState(root + "/nox", plan.digest, async (session) => {
        requireApply(
          await checksum(session.config.policy) === await checksum(c.policy),
          "provider policy changed",
        );
      });
      return { ...c, root, scope, plan, nox: target.baseUrl };
    },
  );
}
