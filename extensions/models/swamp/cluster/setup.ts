import { z } from "npm:zod@4";
import { vaultRef } from "../../provider/contract/contract.ts";
import {
  bytes,
  defaultLayout,
  digest,
  hash,
  layout,
  release,
} from "../serve/state.ts";
import {
  type ClusterPlan,
  type ProviderConfig,
  withValidatedCluster,
} from "./validation.ts";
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
  /** Where the serve lives on the member. The generic names when not set. */
  layout: layout.default({ ...defaultLayout }),
  /**
   * Where the serve's five secret files come from: a vault and a key name
   * each. Serve reads the values at use. This package never holds one.
   */
  sources: z.strictObject({
    club: vaultRef,
    signin: vaultRef,
    key: vaultRef,
    cert: vaultRef,
    ca: vaultRef,
  }),
  serviceRevision: hash,
  workflowHash: hash,
  behaviorHash: hash,
});
export type Controller = z.infer<typeof config> & {
  plan: ClusterPlan;
  /** The operator's entry for the selected provider. Never published. */
  target: ProviderConfig;
  scope: string;
  root: string;
};
type Setup = z.input<typeof config> & { desired: unknown; operator: unknown };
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
        // A provider that names an API origin must name a loopback simulator.
        requireApply(
          target.baseUrl === undefined ||
            origin.safeParse(target.baseUrl).success,
          "loopback provider required",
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
    await save(root, {
      version: 2,
      scope: await checksum([plan.digest, c]),
      attempt: null,
      owner: null,
      binding: null,
      providerId: null,
      operation: null,
      target: null,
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
  const stored = await read(root + "/config.json");
  const c = config.parse(stored);
  // The file holds the parsed settings, defaults included.
  requireApply(
    JSON.stringify(c) === JSON.stringify(stored),
    "noncanonical state",
  );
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
      return { ...c, root, scope, plan, target };
    },
  );
}
