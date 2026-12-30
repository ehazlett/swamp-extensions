/**
 * What the applying behavior hands serve for one member: how to reach it,
 * its settings, and where its secrets come from. Private to the caller.
 */
import { z } from "npm:zod@4";
import { sshTarget } from "../../provider/contract/contract.ts";
import { sshDeliverSecret, type Tools } from "./deliver.ts";
import type { Hub, HubAccess } from "./federation.ts";
import type { Sources } from "./install.ts";
import {
  Channel,
  type DeliverSecret,
  type Guard,
  type Remote,
} from "./remote.ts";
import { binding, check, type Settings, settings } from "./state.ts";

export interface Runtime {
  dir: string;
  config: Settings;
  withVerifiedTarget: Guard;
  /** The SSH work that holds no secret: `sshRemote(context)`. */
  remote: Remote;
  /**
   * The target's private key, read at use. Every secret file goes to the
   * member with it, through `sshDeliverSecret`: never through `@swamp/ssh`.
   */
  sshKey?: () => Promise<string>;
  /**
   * In place of `sshKey`, for tests that inject faults around the real
   * delivery.
   */
  deliverSecret?: DeliverSecret;
  sources: Sources;
  /**
   * In place of serve's own Hub transport, for simulation tests that inject
   * faults. An application leaves it out: serve then makes every Hub request
   * itself, to `config.hub`, and the join token reaches no caller's code.
   */
  hubTransport?: Hub;
  /**
   * Under the live setting, required: the Hub's own federation behavior,
   * `federationHub(context, config.federation)`. It returns no token: the
   * join token goes from the Hub's vault to the member through
   * `sources.join`.
   */
  hubAccess?: HubAccess;
  /**
   * The programs a backup or a restore streams through, for tests that
   * inject faults around the real `ssh`.
   */
  tools?: Partial<Tools>;
  now?: () => number;
  deadlineMs?: number;
  /** Told what is done now, in words for a person. Never a secret. */
  say?: (what: string) => void;
}

const bound = z.strictObject({ ...binding.shape, target: sshTarget });
/** The runtime's settings, once the request is the one they are bound to. */
export function validate(input: unknown, r: Runtime) {
  const { target, ...expected } = bound.parse(input);
  const config = settings.parse(r.config);
  check(
    JSON.stringify(expected) === JSON.stringify(config.expected) &&
      JSON.stringify(target) === JSON.stringify(config.target) &&
      typeof r.withVerifiedTarget === "function" &&
      (typeof r.deliverSecret === "function" ||
        typeof r.sshKey === "function") &&
      r.remote,
  );
  // Live: the Hub's federation behavior and the join token's vault source.
  check(
    config.simulated ||
      (r.hubAccess !== undefined && typeof r.sources.join === "function"),
  );
  return config;
}
/** The guarded way to the member, its target checked first. */
export async function channel(r: Runtime, config: Settings, scope: string) {
  const c = new Channel(
    config,
    scope,
    r.withVerifiedTarget,
    r.remote,
    r.deliverSecret ?? sshDeliverSecret(r.sshKey!),
    r.deadlineMs ?? 120000,
  );
  await c.open();
  return c;
}
