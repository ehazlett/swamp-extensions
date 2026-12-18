/**
 * Live migration helpers: nox-migrate (the host binary that moves the disks
 * and relays cloud-hypervisor's migration stream), the target's "incoming"
 * unit override, and parsing nox-migrate's progress.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { pathExists, type Runner } from "../../_lib/host/exec.ts";
import { HOST_BIN } from "../../_lib/host/components.ts";
import { optRoot } from "../../_lib/host/paths.ts";

export { HOST_BIN };

/** nox-migrate on every host, under vm's root (see HOST_BIN for how it's found). */
export const MIGRATE_BIN = `${optRoot()}/nox-migrate/nox-migrate`;

/**
 * Does this host's nox-host offer all of an area's commands (`nox-host caps`)?
 * A build without `caps` (phase 0's), or no nox-host at all, offers nothing.
 */
export async function hostCan(
  runner: Runner,
  area: string,
  commands: string[],
  bin = HOST_BIN,
): Promise<boolean> {
  if (!(await pathExists(bin))) return false;
  const r = await runner.run(bin, ["caps"], { allowFailure: true });
  if (r.code !== 0) return false;
  try {
    const have =
      (JSON.parse(r.stdout) as { areas?: Record<string, string[]> }).areas
        ?.[area] ?? [];
    return commands.every((c) => have.includes(c));
  } catch {
    return false;
  }
}
/** Refuse to go on without a nox-host offering an area's commands (`hostCan`). */
export async function requireHost(
  runner: Runner,
  area: string,
  commands: string[],
  bin = HOST_BIN,
): Promise<void> {
  if (!(await hostCan(runner, area, commands, bin))) {
    throw new Error(
      `${bin} is missing here or too old to run ${area} ${
        commands.join("/")
      }; upgrade the host's helpers first (host upgrade)`,
    );
  }
}

/** First port nox-migrate receive tries; it takes the next free one up to MIGRATE_PORT_LAST. */
export const MIGRATE_PORT_FIRST = 7460;
export const MIGRATE_PORT_LAST = 7469;
/** Marker in a VM dir while a migration into this host is unfinished. */
export const INCOMING_MARKER = ".migrate-incoming";
/** Per-migration state (token, ready file) in the VM dir. */
export const MIGRATE_DIR = ".migrate";
/** A cold move's pre-copy state on the source (nox-migrate send -offline -state), beside MIGRATE_DIR: it outlives the pre-copy step. */
export const PRECOPY_STATE = "migrate-precopy.state";

/** What the source hands the target: enough to build the same VM there. */
export const ExportSchema = z.object({
  source: z.string().describe("Worker the VM is moving from"),
  spec: z.record(z.string(), z.unknown()).describe(
    "The VM's effective arguments (its spec.json)",
  ),
  instanceId: z.string(),
  vmId: z.string().nullable().default(null).describe(
    "The VM's immutable ID (null from a source from before IDs)",
  ),
  consolePub: z.string().nullable(),
  knownHosts: z.string().nullable(),
  chVersion: z.string().nullable(),
  firmwareTag: z.string().nullable(),
  disks: z.array(
    z.object({
      path: z.string(),
      sizeBytes: z.number(),
      allocatedBytes: z.number(),
    }),
  ),
  guestCaps: z.array(z.string()).default([]).describe(
    "What the guest's nox-agent can do (setip: move its address)",
  ),
  sourceAddress: z.string().nullable().default(null).describe(
    "The source's address on its default route (the target finds its own address toward it)",
  ),
  volumes: z.array(
    z.object({ name: z.string(), serial: z.string(), sectors: z.number() }),
  ).default([])
    .describe(
      "Its durable volumes: the target stands in for them until they've moved there",
    ),
});
export type Export = z.infer<typeof ExportSchema>;

/**
 * Where the target keeps each of the VM's disks: one in the source's
 * volumes dir (<storage>/volumes) goes in the target's (hosts keep their
 * storage at different paths); any other disk keeps its path.
 */
export function targetDiskPath(path: string, volumesDir: string): string {
  const i = path.lastIndexOf("/");
  const dir = path.slice(0, i), base = path.slice(i + 1);
  return dir.endsWith("/volumes") && base && !base.startsWith(".")
    ? `${volumesDir.replace(/\/+$/, "")}/${base}`
    : path;
}

/** The migration record (resource `migration`). */
export const MigrationSchema = z.object({
  phase: z.enum([
    "exported",
    "incoming",
    "precopied",
    "sent",
    "finished",
    "cleaned",
    "aborted",
  ]),
  source: z.string().nullable(),
  target: z.string().nullable(),
  export: ExportSchema.nullable().describe("Set by migrateExport"),
  address: z.string().nullable().describe(
    "host:port of the target's nox-migrate receive",
  ),
  fingerprint: z.string().nullable(),
  token: z.string().nullable().meta({ sensitive: true }).describe(
    "One-time token for this migration's connections (the receiver exits after it)",
  ),
  result: z.record(z.string(), z.unknown()).nullable().describe(
    "nox-migrate send's summary",
  ),
  at: z.string(),
});
export type Migration = z.infer<typeof MigrationSchema>;

export function emptyMigration(phase: Migration["phase"]): Migration {
  return {
    phase,
    source: null,
    target: null,
    export: null,
    address: null,
    fingerprint: null,
    token: null,
    result: null,
    at: new Date().toISOString(),
  };
}

/** Where the target's incoming override goes (a runtime drop-in: a reboot drops it). */
export function incomingDropInPath(unit: string): string {
  return `/run/systemd/system/${unit}.d/50-incoming.conf`;
}

/**
 * The target's unit runs cloud-hypervisor with no VM, waiting for the
 * migration; the persistent drop-in's other steps (nox-host prestart for the
 * taps, stop, poststop) still apply. Sorts after 10-launch.conf, so its ExecStart wins.
 */
export function renderIncomingDropIn(chBinary: string, dir: string): string {
  return `# Managed by @ehazlett/vm — a live migration into this host; removed when it finishes.
[Service]
ExecStart=
ExecStart=${chBinary} --api-socket path=${dir}/api.sock --log-file ${dir}/hypervisor.log
`;
}

/** The host part of a overlay member endpoint ("10.0.0.5:51821" → "10.0.0.5"). */
export function endpointHost(endpoint: string): string {
  const h = endpoint.trim().replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(h)) {
    throw new Error(`bad host endpoint ${endpoint}`);
  }
  return h;
}

/** First port in the range that isn't listening (from `ss -Hltn` output). */
export function pickPort(ssOut: string): number {
  const used = new Set(
    ssOut.split("\n").map((l) => l.trim().split(/\s+/)[3] ?? "").map((a) =>
      Number(a.slice(a.lastIndexOf(":") + 1))
    ),
  );
  for (let p = MIGRATE_PORT_FIRST; p <= MIGRATE_PORT_LAST; p++) {
    if (!used.has(p)) return p;
  }
  throw new Error(
    `no free migration port in ${MIGRATE_PORT_FIRST}-${MIGRATE_PORT_LAST}`,
  );
}

/** nox-migrate's JSON lines; the summary of a send, or the error that ended it. */
export function sendOutcome(
  stdout: string,
): { done: Record<string, unknown> | null; error: string | null } {
  let done: Record<string, unknown> | null = null;
  let error: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (v.phase === "done") done = v;
      if (v.phase === "failed" && typeof v.error === "string") error = v.error;
    } catch { /* not ours */ }
  }
  return { done, error };
}

function size(n: number, unitOf = n): string {
  return unitOf >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : `${(n / 1e6).toFixed(1)} MB`;
}
const base = (p: unknown) => String(p ?? "").replace(/^.*\//, "");

/**
 * A readable log line for one of nox-migrate send's progress lines (the UI's
 * progress view reads these), or null for ones not worth a line.
 */
export function progressText(v: Record<string, unknown>): string | null {
  const st = (v.stats ?? {}) as Record<string, number>;
  const n = (k: string) => Number(v[k] ?? 0);
  switch (v.phase) {
    case "disk-full-progress":
      return `Copying ${base(v.disk)}: ${
        size(n("done"), n("total")).replace(/ [GM]B$/, "")
      } of ${size(n("total"))}`;
    case "disk-running-progress":
      return `Copying ${base(v.disk)}: ${
        size(n("done"), n("total")).replace(/ [GM]B$/, "")
      } of ${size(n("total"))} (checking for changes)`;
    case "disk-full":
      return `Disk copied: ${base(v.disk)}, ${size(st.dataBytes ?? 0)} in ${
        ((st.elapsedS as number) ?? 0).toFixed(1)
      } s (${size(st.wireBytes ?? 0)} sent)`;
    case "disk-running":
      return `Changes while running: ${base(v.disk)}, ${
        st.dataRecords ?? 0
      } blocks resent`;
    case "memory":
      return "Moving memory";
    case "memory-progress":
      // cloud-hypervisor sends the first pass in pieces, so count bytes, not requests. Later passes
      // resend dirty pages, so the sent bytes can pass the VM's size.
      return n("total") > 0
        ? `Memory: ${
          size(Math.min(n("bytes"), n("total")), n("total")).replace(
            / [GM]B$/,
            "",
          )
        } of ${size(n("total"))} sent`
        : `Memory: ${size(n("bytes"))} sent`;
    case "disk-stopped":
      return `Stopped: last disk changes for ${base(v.disk)}, ${
        st.dataRecords ?? 0
      } blocks`;
    case "disk-stopped-progress":
      return `Stopped: checking ${base(v.disk)} for changes, ${
        size(n("done"), n("total")).replace(/ [GM]B$/, "")
      } of ${size(n("total"))}`;
    case "disk-final":
      return `Paused: last disk changes for ${base(v.disk)}, ${
        st.dataRecords ?? 0
      } blocks`;
    case "switched":
      return `Paused: ${
        String(v.ip ?? "its address")
      } now routes to the target`;
    case "done":
      if (v.precopy) {
        return `Disks copied while running, in ${
          (n("elapsedMs") / 1000).toFixed(1)
        } s`;
      }
      // A cold move never pauses (an older nox-migrate sends no offline flag; it moves no memory either).
      if (v.offline || (v.memoryPasses === 0 && v.memoryBytes === 0)) {
        return `Disks moved: ${
          (n("pausedMs") / 1000).toFixed(1)
        } s while stopped`;
      }
      return `Moved: paused ${n("pausedMs")} ms (${
        n("holdMs")
      } ms of it for the disks)`;
    case "failed":
      return `Failed: ${String(v.error ?? "")}`;
    default:
      return null;
  }
}

/** What streamed needs from a method context. */
export interface StreamCtx {
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  signal?: AbortSignal;
}

/** Run a command, logging a readable line for each of its JSON progress lines as they come. */
export async function streamed(
  ctx: StreamCtx,
  cmd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  // swamp-quality-ignore deno-command: stream nox-migrate progress over stdout with separate argv and cancellation
  const child = new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: ctx.signal,
  }).spawn();
  const errText = new Response(child.stderr).text();
  let all = "", buf = "";
  for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
    all += chunk;
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const t = progressText(JSON.parse(line));
        if (t) ctx.logger.info(t);
      } catch { /* not a progress line */ }
    }
  }
  const { code } = await child.status;
  return { code, stdout: all, stderr: await errText };
}

/** An address of this host the source can reach: a given endpoint's host, else our source address toward it. */
export async function ownAddress(
  runner: Runner,
  endpoint: string | null | undefined,
  sourceAddress: string | null,
): Promise<string> {
  if (endpoint) return endpointHost(endpoint);
  if (!sourceAddress) {
    throw new Error(
      "no address to reach the source on (its export has none, and no endpoint was given)",
    );
  }
  const r = (await runner.run("ip", ["-4", "route", "get", sourceAddress], {
    allowFailure: true,
  })).stdout;
  const src = /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(r)?.[1];
  if (!src) {
    throw new Error(`no route from this host to the source (${sourceAddress})`);
  }
  return src;
}
