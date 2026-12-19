import { z } from "npm:zod@4";
import { vaultRef } from "../../provider/contract/contract.ts";
import {
  bytes,
  defaultLayout,
  digest,
  hash,
  layout,
  liveOrigin,
  release,
  releaseUrl,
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
const behaviorName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const config = z.strictObject({
  /**
   * The live setting: a real Hub (this swamp, running the workflow), a
   * provider at any HTTPS origin, the pinned release. `false`, the default,
   * is the simulation: a loopback Hub and loopback providers only.
   */
  live: z.boolean().default(false),
  /** The Hub's origin as members reach it. Loopback in the simulation. */
  hub: z.union([origin, liveOrigin]),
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
  /**
   * The live setting only: the Hub's `@ehazlett/swamp/federation` behavior,
   * and the Hub vault its join tokens go into (key `join-<member>`).
   */
  federation: z.strictObject({
    behavior: behaviorName,
    vault: behaviorName,
  }).optional(),
  serviceRevision: hash,
  workflowHash: hash,
  behaviorHash: hash,
}).refine(
  (c) =>
    c.live
      ? liveOrigin.safeParse(c.hub).success && c.federation !== undefined
      : origin.safeParse(c.hub).success && c.federation === undefined,
  "live needs an HTTPS Hub and its federation behavior; the simulation a loopback Hub",
);
/** The Hub vault key of one member's join token. */
export const joinKey = (member: string) => "join-" + member;
export type Controller = z.infer<typeof config> & {
  plan: ClusterPlan;
  /** The operator's entry for the selected provider. Never published. */
  target: ProviderConfig;
  scope: string;
  root: string;
};
type Setup = z.input<typeof config> & { desired: unknown; operator: unknown };
export const archive = () => bytes("compressed test payload");
/** Where the live setting keeps the pinned release archive. */
export const releaseFile = (root: string) => root + "/release.tar.gz";
const sizedAndPinned = async (data: Uint8Array) =>
  data.length === release.archiveSize &&
  await digest(data) === release.archive;
/**
 * The pinned release archive, for the live setting: the copy in the state
 * directory, or, when there is none, swamp's own from its artifact store,
 * downloaded once and kept. Either is checked by size and SHA-256.
 */
export async function releaseArchive(root: string) {
  const path = releaseFile(root);
  try {
    const data = await privateBytes(path, release.archiveSize);
    requireApply(await sizedAndPinned(data), "release archive changed");
    return data;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const response = await fetch(releaseUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(600000),
  }).catch(() => null);
  requireApply(response?.ok, "release download failed");
  const data = new Uint8Array(await response.arrayBuffer());
  requireApply(await sizedAndPinned(data), "release download is not the pin");
  const tmp = root + "/" + crypto.randomUUID() + ".tmp";
  await write(tmp, data);
  await Deno.rename(tmp, path);
  return data;
}
/**
 * The release the `stable` profile resolves to, with its digests: the pinned
 * build under the live setting, the synthetic pins in the simulation.
 */
export async function resolvedRelease(live: boolean) {
  return live ? { ...release } : await pins();
}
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
  live: boolean,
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
        // The simulation: a provider that names an API origin names a
        // loopback simulator. Live: any origin validation admits (HTTPS, or
        // the offline fake on 127.0.0.1).
        requireApply(
          live || target.baseUrl === undefined ||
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
/** Set up one cluster's state directory, simulated or live. Once. */
export const initialize = (...args: Parameters<typeof initializeSimulation>) =>
  initializeSimulation(...args);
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
  await validated(
    desired,
    operator,
    undefined,
    c.live,
    async (plan, target) => {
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
    },
  );
}
/**
 * Whether a state directory is in live mode, for a record made before (or
 * without) its settings could be checked: false when its settings say so,
 * true otherwise. A directory with no readable settings cannot run live.
 */
export async function simulatedAt(root: string): Promise<boolean> {
  try {
    const stored = await read(root + "/config.json");
    return !(stored && typeof stored === "object" &&
      (stored as { live?: unknown }).live === true);
  } catch {
    return true;
  }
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
    c.live,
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
