/**
 * Private composition API for the applying behavior. Only Outcome is public
 * data. The member is reached over SSH at the target in `config`.
 */
import { z } from "npm:zod@4";
import {
  type SshTarget,
  sshTarget,
  type VaultRef,
} from "../../provider/contract/contract.ts";
import {
  Channel,
  type DeliverSecret,
  type Guard,
  type Remote,
  sshRemote,
} from "./remote.ts";
import {
  Federation,
  type Hub,
  type HubAccess,
  hubTransport,
  memberFlags,
  Reconcile,
  Unavailable,
  Waiting,
} from "./federation.ts";
import {
  install,
  installed,
  observe,
  reconfigure,
  type Sources,
} from "./install.ts";
import { helperPayload } from "./member_helper.ts";
import { previousHelperDigests } from "./member_helper_previous.ts";
import {
  deliverArguments,
  type DeliverContext,
  deliverSecret,
  deliveryRecord,
  sshDeliverSecret,
  vaultValue,
} from "./deliver.ts";
import {
  binding,
  check,
  Foreign,
  id,
  locked,
  pool as poolName,
  release,
  type Settings,
  settings,
  smokeWorkflow,
} from "./state.ts";
export {
  type Binding,
  defaultLayout,
  type HubFederation,
  initializeSimulation,
  type Layout,
  measureBehavior,
  release,
  type Settings,
  smokeWorkflow,
  unit,
} from "./state.ts";
export {
  federationHub,
  type Hub,
  type HubAccess,
  type HubRequest,
  readHub,
  Unavailable,
  Waiting,
} from "./federation.ts";
export type { Sources } from "./install.ts";
export { helperPayload, memberHelper } from "./member_helper.ts";
export {
  deliver,
  DeliveryError,
  type DeliveryRecord,
  sshDeliverSecret,
} from "./deliver.ts";
export {
  type DeliverSecret,
  type Guard,
  type Remote,
  type RemoteFile,
  sshRemote,
  targetGuard,
} from "./remote.ts";

/**
 * The secrets of a bootstrap, by reference. The caller names where each one
 * is (the vault and key of the five secret files; the target names its own
 * key) and never holds a value: each is read here, inside the method, when it
 * is delivered. It needs `context.vaultService`, so it works on the serve or
 * in a local run, not on a remote worker.
 */
export function vaultSecrets(
  context: Pick<DeliverContext, "vaultService">,
  files: Record<Parameters<Sources["secret"]>[0], VaultRef>,
) {
  return {
    sshKey: (target: SshTarget) => () => vaultValue(context, target.key, "key"),
    secret: async (name: Parameters<Sources["secret"]>[0]) =>
      new TextEncoder().encode(
        await vaultValue(context, files[name], "source-failed"),
      ),
    /**
     * The live setting: the join token, from the Hub vault key the Hub's
     * federation behavior minted it into.
     */
    join: (ref: VaultRef) => async () =>
      new TextEncoder().encode(
        await vaultValue(context, ref, "source-failed"),
      ),
  };
}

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
  now?: () => number;
  deadlineMs?: number;
}

type Verdict = "unchecked" | "pending" | "verified";
export interface Outcome {
  /** False under the live setting: a real member and a real Hub. */
  simulated: boolean;
  synthetic: boolean;
  status: "ready" | "blocked" | "pending";
  phase:
    | "guard"
    | "guest"
    | "install"
    | "enrollment"
    | "serve"
    | "visibility"
    | "cleanup"
    | "complete";
  reason:
    | "unverified"
    | "reconcile"
    | "foreign-installation"
    | "hub-unavailable"
    | "check-in-pending"
    | "verified";
  memberId: string | null;
  instanceId: string | null;
  version: string | null;
  guest: Verdict;
  serve: Verdict;
  enrollment: Verdict;
  visibility: Verdict;
}

const bound = z.strictObject({ ...binding.shape, target: sshTarget });
function validate(input: unknown, r: Runtime) {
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
async function channel(r: Runtime, config: Settings, scope: string) {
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

/**
 * Under the live setting, a check-in the Hub or the member has not made yet
 * is waited for, every 5 s, at most 8 times and within the deadline. The
 * simulation answers at once.
 */
async function settle<T>(
  simulated: boolean,
  c: Channel,
  fn: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (
        simulated || !(error instanceof Waiting) || attempt >= 7 ||
        !c.hasTime(10000)
      ) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

export async function bootstrap(input: unknown, r: Runtime): Promise<Outcome> {
  const out: Outcome = {
    simulated: true,
    synthetic: false,
    status: "blocked",
    phase: "guard",
    reason: "unverified",
    memberId: null,
    instanceId: null,
    version: null,
    guest: "unchecked",
    serve: "unchecked",
    enrollment: "unchecked",
    visibility: "unchecked",
  };
  try {
    const config = validate(input, r);
    out.simulated = config.simulated;
    out.synthetic = !!config.synthetic;
    await locked(r.dir, config, async (j) => {
      const c = await channel(r, config, j.scope);
      const federation = new Federation(
        c,
        r.hubTransport ?? hubTransport,
        r.now ?? Date.now,
        config.simulated ? undefined : r.hubAccess,
      );
      out.phase = "guest";
      // Live: the real helper, this package's own, before its first command.
      if (!config.simulated) {
        // A member set up by an earlier release gets the current helper.
        await c.ensureHelper(
          await helperPayload(config.layout),
          await previousHelperDigests(config.layout),
        );
      }
      let g = await observe(c);
      out.guest = "verified";
      if (j.state.phase === "confirmed") {
        out.memberId = j.state.memberId!;
        out.enrollment = "verified";
        check(g.link === "joined");
      }
      out.phase = "enrollment";
      const initial = await federation.read();
      if (initial.member) {
        check(
          j.state.phase === "configured" || j.state.phase === "started" ||
            j.state.phase === "confirmed",
        );
        check(g.link === "joining" || g.link === "joined");
        if (out.memberId) check(out.memberId === initial.member.memberId);
      }
      if (j.state.phase === "client" || j.state.phase === "issuing") {
        check(!g.running && !g.configuredHub && g.link === "unjoined");
        if (j.state.phase === "client") check(!g.token);
      }
      out.phase = "install";
      await install(c, j, g, r.sources);
      g = await observe(c);
      installed(g);
      check(g.client === "installed");
      // The listener, remote-only and the smoke, as the settings ask now:
      // in place, with a restart of a running serve.
      g = await reconfigure(c, g, r.sources);
      out.version = release.version;
      out.phase = "enrollment";
      if (config.simulated && j.state.phase === "client") {
        await federation.issue(j);
        g = await observe(c);
      }
      // Live: a token in the Hub's vault, streamed into the join file. With
      // no join file on the member, `issuing` delivers again.
      if (
        !config.simulated &&
        (j.state.phase === "client" ||
          (j.state.phase === "issuing" && !g.token))
      ) {
        await federation.issueLive(j, r.sources.join!);
        g = await observe(c);
      }
      // Live: a token that expired before the member joined is replaced.
      if (
        !config.simulated && !initial.member &&
        (j.state.phase === "staged" || j.state.phase === "configured" ||
          j.state.phase === "started") &&
        j.state.expires! <= (r.now ?? Date.now)() && g.link !== "joined"
      ) {
        await federation.renewLive(j, g, r.sources.join!);
        g = await observe(c);
      }
      await federation.configure(j, g);
      out.phase = "serve";
      // Live: the first check-in takes a moment after the serve starts.
      const local = await settle(config.simulated, c, () => federation.local());
      if (out.memberId) check(out.memberId === local.memberId);
      if (initial.member) check(initial.member.memberId === local.memberId);
      out.serve = "verified";
      out.memberId = local.memberId;
      out.instanceId = local.instanceId;
      out.enrollment = "verified";
      out.phase = "visibility";
      await settle(
        config.simulated,
        c,
        async () => federation.confirm(local, await federation.read()),
      );
      out.visibility = "verified";
      out.phase = "cleanup";
      if (j.state.phase !== "confirmed") {
        // Live: the used token's vault key goes before the journal says done.
        if (!config.simulated) await federation.forget();
        await j.advance({
          ...j.state,
          phase: "confirmed",
          memberId: local.memberId,
        });
      }
      if (g.token) {
        await c.inspectFile("join");
        await c.apply("remove-join");
        check(!(await observe(c)).token);
      }
    });
    out.phase = "complete";
    out.status = "ready";
    out.reason = "verified";
  } catch (error) {
    if (error instanceof Unavailable || error instanceof Waiting) {
      out.status = "pending";
      out.reason = error instanceof Unavailable
        ? "hub-unavailable"
        : "check-in-pending";
      out.phase = out.enrollment === "verified" ? "visibility" : "enrollment";
      out[out.phase] = "pending";
    } else if (error instanceof Reconcile) out.reason = "reconcile";
    else if (error instanceof Foreign) out.reason = "foreign-installation";
  }
  return out;
}

const pinnedPool = (r: Runtime) => settings.parse(r.config).smoke?.pool;

// Only the trusted caller receives this capability. Revalidate on each call,
// including resumed workflow steps. The caller owns run and placement checks.
// `pool`: the placed smoke for that pool, in place of the settings' own
// `smoke.pool` (the member must have the placed smoke installed).
export function boundMember(input: unknown, r: Runtime, pool?: string) {
  async function invoke(command: () => string[]) {
    try {
      const config = validate(input, r);
      return await locked(r.dir, config, async (j) => {
        check(j.state.phase === "confirmed");
        const c = await channel(r, config, j.scope);
        const f = new Federation(
          c,
          r.hubTransport ?? hubTransport,
          r.now ?? Date.now,
          config.simulated ? undefined : r.hubAccess,
        );
        const local = await f.local();
        check(local.memberId === j.state.memberId);
        await f.confirm(local, await f.read());
        return await c.exec(...command());
      });
    } catch (error) {
      // Preserve retryable visibility signals without forwarding transport details.
      if (error instanceof Unavailable) throw new Unavailable();
      if (error instanceof Waiting) throw new Waiting();
      throw new Error("member operation refused");
    }
  }
  const flags = () => memberFlags(settings.parse(r.config).layout);
  const placed = () => {
    if (pool === undefined) return pinnedPool(r);
    check(pinnedPool(r) !== undefined);
    return poolName.parse(pool);
  };
  return {
    validate: () =>
      invoke(
        () => ["member", ...flags(), "workflow", "validate", smokeWorkflow],
      ),
    /** The smoke, with the placement the settings give its step. */
    submit: (challenge: string) =>
      invoke(
        () => [
          "member",
          ...flags(),
          "workflow",
          "run",
          smokeWorkflow,
          "--input",
          "challenge=" +
          z.string().regex(/^[a-zA-Z0-9_-]{16,128}$/).parse(challenge),
          ...placed() ? ["--input", "pool=" + placed()] : [],
          "--detach",
        ],
      ),
    /** The labels the smoke's step is placed with, or null: local. */
    placement: () => placed() ? { pool: placed()! } : null,
    history: (run: string) =>
      invoke(
        () => [
          "member",
          ...flags(),
          "workflow",
          "history",
          "get",
          id.parse(run),
        ],
      ),
    measure: () => invoke(() => ["measure"]),
  };
}

const verdict = z.enum(["unchecked", "pending", "verified"]);
const output = z.strictObject({
  simulated: z.boolean(),
  synthetic: z.boolean(),
  status: z.enum(["ready", "blocked", "pending"]),
  phase: z.enum([
    "guard",
    "guest",
    "install",
    "enrollment",
    "serve",
    "visibility",
    "cleanup",
    "complete",
  ]),
  reason: z.enum([
    "unverified",
    "reconcile",
    "foreign-installation",
    "hub-unavailable",
    "check-in-pending",
    "verified",
  ]),
  memberId: id.nullable(),
  instanceId: id.nullable(),
  version: z.literal(release.version).nullable(),
  guest: verdict,
  serve: verdict,
  enrollment: verdict,
  visibility: verdict,
});

type Context = Parameters<typeof sshRemote>[0] & {
  vaultService?: DeliverContext["vaultService"];
  writeResource: (
    spec: string,
    name: string,
    data: Outcome,
  ) => Promise<{ name: string }>;
};

// swamp validates a method's arguments together with the definition's global
// arguments, so the top level is not strict. bootstrap() itself is.
const request = z.object({ ...binding.shape, target: sshTarget });
function pick(input: unknown) {
  const { planDigest, providerBinding, machineId, target } = Object(input);
  return { planDigest, providerBinding, machineId, target };
}

// Composition supplies capabilities in a closure. No serialized argument can
// select a transport or impersonate a running claim. The SSH target is an
// argument, and has to be the one the composed runtime is bound to.
// With no `sshKey` and no `deliverSecret` in the runtime, the key is read
// from the vault the target names, inside the method.
export function serveModel(
  runtime?: Omit<Runtime, "remote"> & { remote?: Remote },
) {
  return {
    type: "@ehazlett/swamp/serve",
    version: "2026.12.22.1",
    globalArguments: z.strictObject({}),
    resources: {
      bootstrap: {
        description: "Member bootstrap observation (simulated or live)",
        schema: output,
        lifetime: "infinite",
        garbageCollection: 25,
      },
      delivery: {
        description:
          "One secret delivery: destination path, SHA-256 digest, outcome",
        schema: deliveryRecord,
        lifetime: "infinite",
        garbageCollection: 25,
      },
    },
    methods: {
      deliverSecret: {
        description:
          "Stream one secret over SSH stdin into a 0600 file on a target, " +
          "from a vault, a command on the Hub or a command on another member",
        arguments: deliverArguments,
        execute: (input: unknown, context: DeliverContext) =>
          deliverSecret(input, context),
      },
      bootstrap: {
        description:
          "Bootstrap one bound member over SSH inside the exclusive apply",
        arguments: request,
        execute: async (input: unknown, context: Context) => {
          if (!runtime) {
            throw new Error(
              "bootstrap requires the caller's private runtime",
            );
          }
          try {
            const data = output.parse(
              await bootstrap(pick(input), {
                ...runtime,
                remote: runtime.remote ?? sshRemote(context),
                sshKey: runtime.sshKey ??
                  (() => vaultValue(context, runtime.config.target.key, "key")),
              }),
            );
            const handle = await context.writeResource(
              "bootstrap",
              "member",
              data,
            );
            return { dataHandles: [handle] };
          } catch {
            throw new Error("cannot record bootstrap outcome");
          }
        },
      },
    },
  };
}
export const model = serveModel();
