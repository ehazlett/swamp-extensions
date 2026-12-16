/** Private composition API for the applying behavior. Only Outcome is public data. */
import { z } from "npm:zod@4";
import { Channel, type Guard } from "./channel.ts";
import {
  Federation,
  type Hub,
  memberFlags,
  Reconcile,
  Unavailable,
  Waiting,
} from "./federation.ts";
import { install, installed, observe, type Sources } from "./install.ts";
import {
  binding,
  check,
  id,
  locked,
  release,
  type Settings,
  settings,
} from "./state.ts";
export {
  type Binding,
  initializeSimulation,
  release,
  type Settings,
} from "./state.ts";
export {
  type Hub,
  type HubRequest,
  Unavailable,
  Waiting,
} from "./federation.ts";
export type { Sources } from "./install.ts";
export type { Guard } from "./channel.ts";

export interface Runtime {
  dir: string;
  config: Settings;
  withVerifiedGuest: Guard;
  sources: Sources;
  hub: Hub;
  now?: () => number;
  deadlineMs?: number;
}

type Verdict = "unchecked" | "pending" | "verified";
export interface Outcome {
  simulated: true;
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

function validate(input: unknown, r: Runtime) {
  const expected = binding.parse(input);
  const config = settings.parse(r.config);
  check(
    JSON.stringify(expected) === JSON.stringify(config.expected) &&
      typeof r.withVerifiedGuest === "function",
  );
  return config;
}
function channel(r: Runtime, config: Settings, scope: string) {
  return new Channel(config, scope, r.withVerifiedGuest, r.deadlineMs ?? 30000);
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
    out.synthetic = !!config.synthetic;
    await locked(r.dir, config, async (j) => {
      const c = channel(r, config, j.scope);
      const federation = new Federation(c, r.hub, r.now ?? Date.now);
      out.phase = "guest";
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
      out.version = release.version;
      out.phase = "enrollment";
      if (j.state.phase === "client") {
        await federation.issue(j);
        g = await observe(c);
      }
      await federation.configure(j, g);
      out.phase = "serve";
      const local = await federation.local();
      if (out.memberId) check(out.memberId === local.memberId);
      if (initial.member) check(initial.member.memberId === local.memberId);
      out.serve = "verified";
      out.memberId = local.memberId;
      out.instanceId = local.instanceId;
      out.enrollment = "verified";
      out.phase = "visibility";
      await federation.confirm(local, await federation.read());
      out.visibility = "verified";
      out.phase = "cleanup";
      if (j.state.phase !== "confirmed") {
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
  }
  return out;
}

// Only the trusted caller receives this capability. Revalidate on each call,
// including resumed workflow steps. The caller owns run and placement checks.
export function boundMember(input: unknown, r: Runtime) {
  async function invoke(command: () => string[]) {
    try {
      const config = validate(input, r);
      return await locked(r.dir, config, async (j) => {
        check(j.state.phase === "confirmed");
        const c = channel(r, config, j.scope);
        const f = new Federation(c, r.hub, r.now ?? Date.now);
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
  return {
    validate: () =>
      invoke(
        () => ["member", ...memberFlags, "workflow", "validate", "aster-smoke"],
      ),
    submit: (challenge: string) =>
      invoke(
        () => [
          "member",
          ...memberFlags,
          "workflow",
          "run",
          "aster-smoke",
          "--input",
          "challenge=" +
          z.string().regex(/^[a-zA-Z0-9_-]{16,128}$/).parse(challenge),
          "--detach",
        ],
      ),
    history: (run: string) =>
      invoke(
        () => [
          "member",
          ...memberFlags,
          "workflow",
          "history",
          "get",
          id.parse(run),
        ],
      ),
    measure: () => invoke(() => ["measure"]),
  };
}

export { guestGuard } from "./channel.ts";

const verdict = z.enum(["unchecked", "pending", "verified"]);
const output = z.strictObject({
  simulated: z.literal(true),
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

interface Context {
  writeResource: (
    spec: string,
    name: string,
    data: Outcome,
  ) => Promise<{ name: string }>;
}

// Composition supplies capabilities in a closure. No serialized argument can
// select a transport or impersonate a running claim.
export function serveModel(runtime?: Runtime) {
  return {
    type: "@ehazlett/swamp/serve",
    version: "2026.12.16.3",
    globalArguments: z.strictObject({}),
    resources: {
      bootstrap: {
        description: "Simulated member bootstrap observation",
        schema: output,
        lifetime: "infinite",
        garbageCollection: 25,
      },
    },
    methods: {
      bootstrap: {
        description:
          "Bootstrap one bound member inside the exclusive simulated apply",
        arguments: binding,
        execute: async (input: unknown, context: Context) => {
          if (!runtime) {
            throw new Error(
              "bootstrap requires the controller's private runtime",
            );
          }
          try {
            const data = output.parse(await bootstrap(input, runtime));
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
