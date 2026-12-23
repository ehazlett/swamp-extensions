/**
 * Test double of `@ehazlett/swamp/worker` for the simulation, where the
 * member is serve's helper double and has no real swamp to make worker
 * tokens with. Same methods and records as the worker package; it keeps
 * each worker machine's state in `<stateDir>/<name>@<address>.json` and
 * "delivers" its two tokens (made up here, at random) into
 * `<stateDir>/secrets/<name>@<address>/`, 0600, which the secret audit leaves
 * out as it leaves out a worker's `secrets`. Clusters can share one
 * definition: two workers of one name are two machines.
 *
 * `<stateDir>/control.json`, when there, makes a method fail:
 * `{"fail": {"<worker>:<method>": "<reason>"}}`, and takes longer with
 * `{"hold": {"<worker>:<method>": <ms>}}` (`<stateDir>/held` says it began). `<worker>@<address>` in place of
 * `<worker>` is that one machine's.
 *
 * `<stateDir>/../network.json`, when there, lists the paths the network lets
 * through as `<from address> <to address> tcp <port>`. A worker that starts and
 * has none to its serve does not connect, as with the worker package.
 *
 * The cluster passes every setting as a global argument of the call; the
 * definition holds only `stateDir`.
 */
import { z } from "npm:zod@4";

const settings = z.object({
  stateDir: z.string().startsWith("/"),
  target: z.object({ host: z.string(), address: z.string() }).passthrough()
    .optional(),
  name: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/).optional(),
  labels: z.record(z.string(), z.string()).optional(),
  url: z.string().regex(/^wss:\/\//).optional(),
  ca: z.unknown().optional(),
  release: z.unknown().optional(),
  layout: z.unknown().optional(),
  member: z.object({
    target: z.object({ address: z.string() }).passthrough(),
  }).passthrough()
    .optional(),
  tokenDuration: z.string().optional(),
  drainTimeoutSec: z.number().optional(),
  concurrency: z.number().optional(),
});
type Settings = z.infer<typeof settings>;
const scalar = z.union([z.string(), z.boolean(), z.number(), z.null()]);
const record = z.object({
  worker: z.string(),
  host: z.string(),
  phase: z.string(),
  ok: z.boolean(),
  reason: z.string().optional(),
  release: z.string(),
  machineId: z.string().nullable(),
  files: z.array(z.object({ path: z.string(), sha256: z.string() })),
  secrets: z.array(
    z.object({ path: z.string(), sha256: z.string(), source: z.string() }),
  ),
  summary: z.record(z.string(), scalar),
  steps: z.array(z.unknown()),
});
type Record_ = z.infer<typeof record>;

interface Worker {
  installed: boolean;
  labels: Record<string, string> | null;
  token: boolean;
  serverToken: boolean;
  started: boolean;
  starts: number;
  machineId: string;
  url: string | null;
  /** Its token is bound to its machine id, since it first connected. */
  bound?: boolean;
  /** When its enrollment token ends. */
  ends?: string;
  /** How many times `remove` ran, and `revoke`. */
  removed?: number;
  revoked?: number;
}

async function sha256(text: string) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).toHex();
}

class Failed extends Error {}

/** One worker machine of the double: its worker's name and its address. */
const machineKey = (s: Settings) => s.name + "@" + s.target!.address;

async function act(
  s: Settings,
  method: string,
): Promise<Record_> {
  if (!s.name || !s.target || !s.labels || !s.url || !s.member) {
    throw new Error("worker double: settings missing");
  }
  const name = s.name;
  const machine = machineKey(s);
  const file = s.stateDir + "/" + machine + ".json";
  const control = JSON.parse(
    await Deno.readTextFile(s.stateDir + "/control.json").catch(() => "{}"),
  ) as { fail?: Record<string, string>; hold?: Record<string, number> };
  const hold = control.hold?.[machine + ":" + method] ??
    control.hold?.[name + ":" + method];
  if (hold) {
    await Deno.writeTextFile(s.stateDir + "/held", machine + " " + method);
    await new Promise((r) => setTimeout(r, hold));
  }
  const w: Worker = JSON.parse(
    await Deno.readTextFile(file).catch(() =>
      JSON.stringify({
        installed: false,
        labels: null,
        token: false,
        serverToken: false,
        started: false,
        starts: 0,
        machineId: crypto.randomUUID(),
        url: null,
      })
    ),
  );
  const rec: Record_ = {
    worker: name,
    host: s.target.host,
    phase: {
      install: "installed",
      deliverToken: "token",
      connect: "connected",
      health: "health",
      drain: "drained",
      remove: "removed",
      revoke: "revoked",
    }[method] ?? method,
    ok: true,
    release: "double",
    machineId: w.started ? w.machineId : null,
    files: [],
    secrets: [],
    summary: {},
    steps: [],
  };
  const fail = control.fail?.[machine + ":" + method] ??
    control.fail?.[name + ":" + method];
  if (fail) {
    rec.ok = false;
    rec.reason = fail;
    return rec;
  }
  const secrets = s.stateDir + "/secrets/" + machine;
  const deliver = async (what: "token" | "server-token") => {
    await Deno.mkdir(secrets, { recursive: true, mode: 0o700 });
    const value = name + "." + crypto.randomUUID() + crypto.randomUUID();
    await Deno.writeTextFile(secrets + "/" + what, value, { mode: 0o600 });
    rec.secrets.push({
      path: "/var/lib/swamp-worker/secrets/" + what,
      sha256: await sha256(value),
      source: "minted",
    });
  };
  // Every call that did something, in order.
  await Deno.writeTextFile(
    s.stateDir + "/calls.log",
    machine + " " + method + "\n",
    { append: true },
  );
  switch (method) {
    case "install":
      rec.summary.binary = w.installed ? "kept" : "installed";
      rec.summary.unit = w.installed ? "kept" : "installed";
      rec.summary.ca = w.installed ? "kept" : "copied";
      w.installed = true;
      break;
    case "deliverToken":
      if (!w.installed) throw new Failed("not-installed");
      if (w.labels && JSON.stringify(w.labels) !== JSON.stringify(s.labels)) {
        throw new Failed("labels-changed");
      }
      w.labels = s.labels;
      if (w.ends && Date.parse(w.ends) <= Date.now()) w.token = false;
      rec.summary.token = w.token ? "kept" : "minted";
      rec.summary.serverToken = w.serverToken ? "kept" : "minted";
      if (!w.token) {
        await deliver("token");
        w.bound = false;
        w.ends = new Date(Date.now() + 90 * 86400000).toISOString();
      }
      if (!w.serverToken) await deliver("server-token");
      w.token = w.serverToken = true;
      break;
    case "connect":
      if (!w.token || !w.serverToken) throw new Failed("no-token");
      {
        const open = JSON.parse(
          await Deno.readTextFile(s.stateDir + "/../network.json").catch(() =>
            "null"
          ),
        ) as string[] | null;
        const port = new URL(s.url.replace("wss:", "https:")).port;
        const path =
          `${s.target.address} ${s.member.target.address} tcp ${port}`;
        if (open && !open.includes(path)) {
          throw new Failed(
            "worker machine cannot reach the serve at " + s.url.slice(6) +
              " (timeout)",
          );
        }
      }
      rec.summary.start = w.started && w.url === s.url
        ? "unchanged"
        : w.started
        ? "restarted"
        : "started";
      if (rec.summary.start !== "unchanged") w.starts++;
      w.started = w.bound = true;
      w.url = s.url;
      rec.machineId = w.machineId;
      rec.summary.bound = true;
      rec.summary.status = "idle";
      break;
    case "health":
      rec.summary.active = w.started ? "active" : "inactive";
      rec.summary.status = w.started ? "idle" : "absent";
      rec.summary.tokenState = w.token ? "enrolled" : "absent";
      rec.summary.labels = true;
      // As the member has it: a worker that stops keeps its binding.
      rec.summary.bound = w.started || w.bound === true;
      rec.summary.installed = w.installed;
      rec.summary.tokenFiles = w.token && w.serverToken;
      rec.summary.serverTokens = w.serverToken ? 1 : 0;
      if (w.token && w.ends) {
        rec.summary.tokenExpiresAt = w.ends;
        if (Date.parse(w.ends) <= Date.now()) {
          rec.summary.tokenState = "expired";
        }
      }
      rec.summary.healthy = w.started && w.token && w.serverToken &&
        rec.summary.tokenState === "enrolled";
      break;
    case "drain":
      rec.summary.stop = w.started ? "stopped" : "inactive";
      w.started = false;
      break;
    case "remove":
      // Drain, delete the unit and token files, revoke both tokens.
      rec.summary.token = w.token ? "revoked" : "absent";
      rec.summary.revokedServerTokens = w.serverToken ? 1 : 0;
      await Deno.remove(secrets, { recursive: true }).catch(() => {});
      w.started = false;
      w.token = w.serverToken = false;
      w.labels = null;
      w.removed = (w.removed ?? 0) + 1;
      break;
    case "revoke":
      // On the member only: the machine is gone, and its files with it.
      rec.summary.token = w.token ? "revoked" : "absent";
      rec.summary.revokedServerTokens = w.serverToken ? 1 : 0;
      await Deno.remove(secrets, { recursive: true }).catch(() => {});
      w.started =
        w.token =
        w.serverToken =
        w.installed =
          false;
      w.labels = null;
      w.revoked = (w.revoked ?? 0) + 1;
      break;
    default:
      throw new Error("worker double: no method " + method);
  }
  await Deno.writeTextFile(file, JSON.stringify(w), { mode: 0o600 });
  return rec;
}

interface Context {
  globalArgs: unknown;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
}
const method = (name: string) => ({
  description: "The worker package's " + name + ", made up",
  // As the worker package: `remove` is not a delete of the definition's data.
  kind: "action" as const,
  arguments: z.object({}),
  async execute(_: unknown, ctx: Context) {
    const s = settings.parse(ctx.globalArgs);
    let rec: Record_;
    try {
      rec = await act(s, name);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      rec = {
        worker: s.name!,
        host: s.target!.host,
        phase: name,
        ok: false,
        reason: error.message,
        release: "double",
        machineId: null,
        files: [],
        secrets: [],
        summary: {},
        steps: [],
      };
    }
    const handle = await ctx.writeResource(
      "worker",
      rec.phase + "-" + rec.host,
      rec,
    );
    if (!rec.ok) throw new Error("worker " + name + " failed: " + rec.reason);
    return { dataHandles: [handle] };
  },
});

export const model = {
  type: "@test/worker-double",
  version: "2026.12.20.1",
  globalArguments: settings,
  resources: {
    worker: {
      description: "What a method did, as the worker package records it",
      schema: record,
      lifetime: "infinite",
      garbageCollection: 25,
    },
  },
  methods: {
    install: method("install"),
    deliverToken: method("deliverToken"),
    connect: method("connect"),
    health: method("health"),
    drain: method("drain"),
    remove: method("remove"),
    revoke: method("revoke"),
  },
};
