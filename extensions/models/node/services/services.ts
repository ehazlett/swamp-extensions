/**
 * `@ehazlett/node/services` — read and control a node's services through
 * systemd, OpenRC, or launchd, with one set of methods and one record shape
 * (`ehazlett.node.service/v1`) for all three.
 *
 * `stop`, `restart`, and `disable` interrupt or retire a running service, so
 * they refuse to run without `confirm: true`. Every action reads the service
 * first and does nothing when it is already in the requested state.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  catFile,
  commandLocale,
  type CommandResult,
  instanceName,
  runCommand,
} from "../../_lib/command.ts";
import { nodeName } from "../../_lib/node.ts";
import { identity, PrivilegeError, type Runner } from "../../_lib/privilege.ts";
import {
  detectManager,
  type Manager,
  type ServiceState,
  type Verb,
} from "./managers.ts";

/** Schema identifier of a service record. */
export const SERVICE_SCHEMA = "ehazlett.node.service/v1" as const;

/** One service as last read or changed. */
export const ServiceSchema = z.object({
  schema: z.literal(SERVICE_SCHEMA),
  hostname: z.string().min(1),
  manager: z.enum(["systemd", "openrc", "launchd"]),
  name: z.string().min(1),
  domain: z.string().nullable().describe("launchd domain; null elsewhere"),
  exists: z.boolean().describe("Known to the manager (launchd: loaded)"),
  state: z.enum([
    "running",
    "stopped",
    "failed",
    "starting",
    "stopping",
    "unknown",
  ]),
  detail: z.string().nullable().describe("The manager's own state words"),
  enabled: z.boolean().nullable().describe(
    "Starts at boot; null where the manager has no setting for it",
  ),
  pid: z.number().int().positive().nullable(),
  action: z.enum(["status", "start", "stop", "restart", "enable", "disable"]),
  changed: z.boolean().describe("Whether the action changed anything"),
  at: z.string().datetime(),
});

/** One service record. */
export type ServiceRecord = z.infer<typeof ServiceSchema>;

/**
 * systemd unit names, OpenRC service names, and launchd labels: letters,
 * digits, and `. _ - @ :`, never starting with `-`, so a name can never be
 * read as an option.
 */
const NameSchema = z.string().min(1).max(256).regex(
  /^[A-Za-z0-9_.@:][A-Za-z0-9_.@:-]*$/,
  "letters, digits, and . _ - @ : only, not starting with -",
).describe("systemd unit, OpenRC service, or launchd label");

const DomainSchema = z.string().regex(
  /^(system|(gui|user)\/\d+)$/,
  "system, gui/<uid>, or user/<uid>",
).default("system").describe("launchd domain; ignored on Linux");

const TargetArgs = z.object({ name: NameSchema, domain: DomainSchema });
const ConfirmedArgs = TargetArgs.extend({
  confirm: z.boolean().default(false).describe(
    "Must be true: this interrupts or retires a running service",
  ),
});

type TargetArgsT = z.infer<typeof TargetArgs>;
type ConfirmedArgsT = z.infer<typeof ConfirmedArgs>;

const GlobalArgsSchema = z.object({
  commandTimeoutMs: z.number().int().min(1000).max(120_000).default(10_000)
    .describe("Upper bound on each read"),
  actionTimeoutMs: z.number().int().min(1000).max(900_000).default(240_000)
    .describe(
      "Upper bound on each change; systemd may take 90s to stop and 90s to start a unit",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Everything the methods need from the machine. */
export type ServiceHost = {
  os: string;
  hostname(): string;
  readTextFile(path: string, timeoutMs: number): Promise<string>;
  run: Runner;
  now(): Date;
  /** Wait, while a change settles. */
  sleep(ms: number): Promise<void>;
};

/** The real machine this process runs on. */
export function liveServiceHost(): ServiceHost {
  const locale = commandLocale();
  return {
    os: Deno.build.os,
    hostname: () => Deno.hostname(),
    readTextFile: (path, t) => catFile(path, t, locale),
    run: (cmd, args, t): Promise<CommandResult> =>
      runCommand(cmd, args, t, locale),
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

type Context = {
  globalArgs: GlobalArgs;
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** Whether `s` already is what `verb` would make it. */
export function alreadyDone(verb: Verb, s: ServiceState): boolean {
  switch (verb) {
    case "start":
      return s.state === "running" || s.state === "starting";
    case "stop":
      // A failed unit the manager is about to restart is not stopped: stop
      // is the only thing that ends the loop.
      return s.state === "stopped" ||
        (s.state === "failed" && s.restarting !== true);
    case "enable":
      return s.enabled === true;
    case "disable":
      return s.enabled === false;
    case "restart":
      return false;
  }
}

/**
 * Why `after` shows `verb` did not take effect, or null if it did. `before`
 * tells a launchd KeepAlive respawn (a new pid) from a job still exiting.
 */
export function shortfall(
  verb: Verb,
  before: ServiceState,
  after: ServiceState,
): string | null {
  switch (verb) {
    case "start":
    case "restart":
      return after.state === "running" || after.state === "starting" ||
          after.finished
        ? null
        : `is ${after.detail ?? after.state} after ${verb}`;
    case "stop":
      if (
        after.state === "stopped" ||
        (after.state === "failed" && after.restarting !== true)
      ) return null;
      return after.pid !== null && before.pid !== null &&
          after.pid !== before.pid
        ? `was restarted after stop (pid ${before.pid} became ${after.pid}); a launchd KeepAlive job is respawned by launchd, so disable it first`
        : `is ${after.detail ?? after.state} after stop`;
    case "enable":
      return after.enabled === true
        ? null
        : `is ${
          after.enabled === false ? "still disabled" : "without a boot setting"
        } after enable`;
    case "disable":
      return after.enabled === false
        ? null
        : `is ${
          after.enabled === true ? "still enabled" : "without a boot setting"
        } after disable`;
  }
}

/**
 * The data instance for a service on a host: readable, and unique even where
 * sanitising or the `-` separator would merge two (host `web` and service
 * `01-nginx` against `web-01` and `nginx`; `getty@tty1` against `getty-tty1`;
 * one label in two launchd domains).
 */
export async function serviceInstance(
  node: string,
  domain: string | null,
  name: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode([node, domain ?? "", name].join("\0")),
    ),
  );
  const tag = [...digest.slice(0, 4)].map((b) =>
    b.toString(16).padStart(2, "0")
  )
    .join("");
  return instanceName(
    `${node}--${domain ? `${domain.replace("/", "-")}-` : ""}${name}-${tag}`,
  );
}

/** Whether two reads of a service show a different service. */
function differs(a: ServiceState, b: ServiceState): boolean {
  return a.exists !== b.exists || a.state !== b.state ||
    a.detail !== b.detail || a.enabled !== b.enabled || a.pid !== b.pid;
}

/** Poll interval while a change settles. */
const SETTLE_POLL_MS = 250;
/** Longest a change is given to settle after its command returns. */
const SETTLE_MAX_MS = 30_000;

async function run(
  action: "status" | Verb,
  args: TargetArgsT,
  host: ServiceHost,
  context: Context,
): Promise<{ dataHandles: { name: string }[] }> {
  const g = context.globalArgs;
  const t = g.commandTimeoutMs;
  const [who, node] = await Promise.all([
    identity(host.run, t),
    nodeName(host.os, () => host.hostname(), host.run, t),
  ]);
  const manager: Manager = await detectManager(host, {
    run: host.run,
    who,
    readTimeoutMs: t,
    actionTimeoutMs: g.actionTimeoutMs,
  });
  const domain = manager.kind === "launchd" ? args.domain : null;
  const before = await manager.status(args.name, args.domain);
  const label = domain ? `${domain}/${before.name}` : before.name;
  let after = before;
  let changed = false;
  let failure: unknown = null;
  if (action !== "status") {
    if (!before.exists && manager.needsExisting(action)) {
      throw new Error(
        manager.kind === "launchd"
          ? `${label} is not loaded on ${node}; load it with launchctl bootstrap ${args.domain} <plist> first`
          : `${manager.kind} has no service ${args.name} on ${node}`,
      );
    }
    const refusal = manager.refuse(action, before);
    if (refusal !== null) throw new Error(`refusing to ${action}: ${refusal}`);
    if (alreadyDone(action, before)) {
      context.logger.info(
        "{service} on {node} is already {state}; nothing to do",
        {
          service: label,
          node,
          state: action === "enable" || action === "disable"
            ? `${action}d`
            : before.detail ?? before.state,
        },
      );
    } else {
      context.logger.info("{action} {service} on {node} via {manager}", {
        action,
        service: label,
        node,
        manager: manager.kind,
      });
      try {
        await manager.act(action, before, args.domain);
      } catch (e) {
        // Without the privilege nothing ran; there is no new state to record.
        if (e instanceof PrivilegeError) throw e;
        failure = e;
      }
      after = await manager.status(args.name, args.domain);
      // A service may take a moment to start or stop after the command
      // returns (launchctl kill returns once the signal is sent). Bounded by
      // both a poll count and wall time, since a status read can be slow.
      const settle = Math.min(SETTLE_MAX_MS, g.actionTimeoutMs);
      const polls = Math.ceil(settle / SETTLE_POLL_MS);
      const deadline = host.now().getTime() + settle;
      for (
        let i = 0;
        i < polls && failure === null &&
        shortfall(action, before, after) !== null &&
        host.now().getTime() < deadline;
        i++
      ) {
        await host.sleep(SETTLE_POLL_MS);
        after = await manager.status(args.name, args.domain);
      }
      // A command that ran is a change; one that failed changed only what
      // the service now shows differently.
      changed = failure === null || differs(before, after);
    }
  }
  const { finished: _f, runlevels: _r, restarting: _x, ...state } = after;
  const record = ServiceSchema.parse({
    schema: SERVICE_SCHEMA,
    hostname: node,
    manager: manager.kind,
    ...state,
    domain,
    action,
    changed,
    at: host.now().toISOString(),
  });
  // Written before judging the outcome, so a failed action still leaves the
  // state it produced on record.
  const handle = await context.writeResource(
    "service",
    await serviceInstance(node, domain, before.name),
    record,
  );
  if (failure !== null) throw failure;
  const missed = action === "status" || !changed
    ? null
    : shortfall(action, before, after);
  if (missed !== null) {
    throw new Error(`${label} on ${node} ${missed}`);
  }
  context.logger.info("{service} on {node}: {detail}, {boot}", {
    service: label,
    node,
    detail: after.exists ? after.detail ?? after.state : "not found",
    boot: after.enabled === null
      ? "boot setting unknown"
      : after.enabled
      ? "enabled at boot"
      : "disabled at boot",
  });
  return { dataHandles: [handle] };
}

function requireConfirm(action: Verb, args: ConfirmedArgsT): void {
  if (args.confirm !== true) {
    throw new Error(
      `${action} interrupts or retires a running service; pass confirm: true to ${action} ${args.name}`,
    );
  }
}

type Seam = { _host?: ServiceHost };

/** The `@ehazlett/node/services` model. */
export const model = {
  type: "@ehazlett/node/services",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    service: {
      description:
        "A service's state after the last method on it (ehazlett.node.service/v1), one instance per host and service",
      schema: ServiceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    status: {
      description: "Read a service's run state and boot setting",
      arguments: TargetArgs,
      execute: (args: TargetArgsT & Seam, context: Context) =>
        run("status", args, args._host ?? liveServiceHost(), context),
    },
    start: {
      description: "Start a service unless it is already running",
      arguments: TargetArgs,
      execute: (args: TargetArgsT & Seam, context: Context) =>
        run("start", args, args._host ?? liveServiceHost(), context),
    },
    stop: {
      description: "Stop a running service (requires confirm: true)",
      arguments: ConfirmedArgs,
      execute: async (args: ConfirmedArgsT & Seam, context: Context) => {
        requireConfirm("stop", args);
        return await run(
          "stop",
          args,
          args._host ?? liveServiceHost(),
          context,
        );
      },
    },
    restart: {
      description: "Restart a service (requires confirm: true)",
      arguments: ConfirmedArgs,
      execute: async (args: ConfirmedArgsT & Seam, context: Context) => {
        requireConfirm("restart", args);
        return await run(
          "restart",
          args,
          args._host ?? liveServiceHost(),
          context,
        );
      },
    },
    enable: {
      description: "Start a service at boot (does not start it now)",
      arguments: TargetArgs,
      execute: (args: TargetArgsT & Seam, context: Context) =>
        run("enable", args, args._host ?? liveServiceHost(), context),
    },
    disable: {
      description:
        "Stop a service starting at boot (requires confirm: true; does not stop it now)",
      arguments: ConfirmedArgs,
      execute: async (args: ConfirmedArgsT & Seam, context: Context) => {
        requireConfirm("disable", args);
        return await run(
          "disable",
          args,
          args._host ?? liveServiceHost(),
          context,
        );
      },
    },
  },
};
