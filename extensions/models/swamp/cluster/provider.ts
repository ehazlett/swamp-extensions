/**
 * The cluster's only way to a machine provider: the contract methods of the
 * provider behavior the operator's configuration names, run through
 * `context.runModel`. Nothing here knows which provider that is.
 *
 * `runModel` exists only where the method runs on the orchestrator, and counts
 * towards swamp's limit of 100 calls in one method execution, with every call
 * the provider makes itself. Callers bound their loops. It takes the provider
 * behavior's lock for each call, so clusters that share one wait for each other
 * (`callShared`), and lets go of it before the result is read, so results are
 * read by the version each call wrote (`writtenRecords`).
 */
import { z } from "npm:zod@4";
import {
  callShared,
  capabilities,
  type ClusterIdentity,
  type EnsurePublicAddress,
  KEY_MATERIAL,
  machine,
  type MachineIdentity,
  methodArguments,
  type MethodName,
  methodRecords,
  networkPaths,
  operation,
  type OperationHandle,
  publicAddress,
  type SetNetworkPaths,
  writtenRecords,
} from "../../provider/contract/contract.ts";
import { Refusal, requireApply } from "./state.ts";

export interface Context {
  /** The step's log: each line reaches whoever follows the run as it is said. */
  logger?: { info(message: string, props?: Record<string, unknown>): void };
  runModel?: (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    | {
      ok: true;
      resources: {
        name: string;
        version?: number;
        tags?: Record<string, string>;
      }[];
    }
    | { ok: false; error: { message: string } }
  >;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<
    { name: string; version?: number; attributes: Record<string, unknown> }[]
  >;
  /** swamp's data query, for a record's exact version. */
  queryData?: (predicate: string) => Promise<unknown[]>;
  /**
   * swamp's vaults. Serve reads from them. This package reads and writes two
   * keys of its own: the one its member's backups are encrypted with, and both
   * CAs while its workers trust the old and the new one.
   */
  vaultService?: {
    get(vault: string, key: string): Promise<string>;
    put?(vault: string, key: string, value: string): Promise<void>;
    delete?(vault: string, key: string): Promise<void>;
  };
}

/** This behavior's own records, where swamp runs a method on its host. */
export interface OwnRecords {
  modelType?: unknown;
  modelId?: string;
  dataRepository?: {
    findAllForModel(type: unknown, id?: string): Promise<{ name: string }[]>;
    delete(type: unknown, id: string | undefined, name: string): Promise<void>;
  };
}

/**
 * What a step is doing now, for whoever follows the run. Said before each part
 * that takes a while, in words for a person. Never a secret or an address.
 */
export function say(
  context: Pick<Context, "logger">,
  message: string,
  props: Record<string, string> = {},
) {
  context.logger?.info(message, props);
}

/** One printable line of what a provider said, or nothing of it. */
export function diagnostic(message: unknown) {
  const text = typeof message === "string" ? message : "";
  if (KEY_MATERIAL.test(text)) return "diagnostic withheld";
  const line = text.split(/\r?\n/)[0].replace(/[^\x20-\x7e]/g, "?").trim();
  return line.slice(0, 120) || "no diagnostic";
}

/** The contract methods of one provider behavior. Every result is checked. */
export function provider(context: Context, behavior: string) {
  async function run<T>(
    method: MethodName,
    input: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<T> {
    requireApply(
      context.runModel,
      "provider calls need the orchestrator: run this step without a placement",
    );
    const args = methodArguments[method].parse(input);
    const result = await callShared(context.runModel, {
      definition: behavior,
      method,
      arguments: args,
    });
    // An unknown behavior, a provider that is not installed and a method that
    // failed all end here, before anything is read or written.
    if (!result.ok) {
      throw new Refusal("provider: " + diagnostic(result.error.message));
    }
    const spec = methodRecords[method];
    const written = await writtenRecords(
      context,
      behavior,
      spec,
      result.resources,
    );
    const parsed = schema.safeParse(written[0]?.attributes);
    requireApply(
      written.length === 1 && parsed.success &&
        !KEY_MATERIAL.test(JSON.stringify(parsed.data)),
      "provider broke the contract: " + method,
    );
    return parsed.data;
  }
  return {
    capabilities: () => run("capabilities", {}, capabilities),
    ensureMachine: (request: z.infer<typeof methodArguments.ensureMachine>) =>
      run("ensureMachine", request, machine),
    inspectMachine: (identity: MachineIdentity) =>
      run("inspectMachine", { machine: identity }, machine),
    inspectOperation: (handle: OperationHandle) =>
      run("inspectOperation", { operation: handle }, operation),
    /** Only for a machine the journal binds: the narrow destroy. */
    deleteMachine: (identity: MachineIdentity) =>
      run("deleteMachine", { machine: identity }, machine),
    /** A new SSH key, for a provider with that feature. */
    rotateKey: (identity: MachineIdentity, rotation: string) =>
      run("rotateKey", { machine: identity, rotation }, machine),
    /** Every path the cluster needs, or none: replaces what it had. */
    setNetworkPaths: (request: SetNetworkPaths) =>
      run("setNetworkPaths", request, networkPaths),
    /** Whether it has exactly these. Changes nothing. */
    inspectNetworkPaths: (request: SetNetworkPaths) =>
      run("inspectNetworkPaths", request, networkPaths),
    /** For a provider with the feature `public-address`. */
    ensurePublicAddress: (request: EnsurePublicAddress) =>
      run("ensurePublicAddress", request, publicAddress),
    deletePublicAddress: (cluster: ClusterIdentity) =>
      run("deletePublicAddress", { cluster }, publicAddress),
  };
}
export type Provider = ReturnType<typeof provider>;
