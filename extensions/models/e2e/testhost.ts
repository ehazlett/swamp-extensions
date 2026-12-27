/**
 * `@ehazlett/e2e/testhost` — test-only hooks on an e2e test host (a worker
 * labelled `e2e: vm`), for the suites that need more than the packages' own
 * methods give:
 *
 * - `noxCheck`: whether this host can reach a nox server: nox-bootstrap or
 *   nox's console agent on it, and a TCP connect to each given nox URL.
 * - `isolate` / `release`: block (and unblock) this host's traffic to the given
 *   nox URLs with an nft table of its own (`inet e2e_nonox`), so a suite can
 *   prove it needs no nox on a host that could otherwise reach one.
 * - `watch` / `watchStop`: ping guests from this host for the length of a
 *   change, and record each VM's VMM process (its unit's main PID), so a suite
 *   can assert the guests never stopped and stayed reachable.
 * - `probe`: ping a guest from this host for a while and record round-trip
 *   times and loss (instance probe-<name>), so a suite can compare a link
 *   before and after QoS shapes it. The host's pings go out the overlay's
 *   bridge and the replies come back through it, so they cross the guest's
 *   down and up shaping both.
 * - `clients`: connect to an edge on this host from several source addresses,
 *   with a small backend behind it for as long as that takes, and record who
 *   was served and who was refused, for the access rules suite.
 * - `breakMove` / `unbreakMove`: make a NAT network's host move fail part way
 *   (after its bridge is renamed and its table swapped), by putting a file
 *   where the network's new unit drop-in dir goes.
 * - `resetOldLayout`: put an empty host (no VMs, no networks) back on the
 *   names it had before vm's own (/var/lib/nox, /opt/nox, 90-nox.conf), so
 *   the upgrade suite can set it up with the pre-move release again.
 *
 * Never for fleet hosts: everything here changes the host on purpose.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, pathExists, type Runner } from "../_lib/host/exec.ts";
import { agentExec } from "../_lib/host/noxagent.ts";

/** The nft table `isolate` adds. */
export const ISOLATE_TABLE = "e2e_nonox";
/** What a `breakMove` file holds, so `unbreakMove` removes only its own. */
export const BREAK_MARKER =
  "e2e breakMove: the move of this network fails here\n";

const NOX_BOOTSTRAP = "/usr/local/bin/nox-bootstrap";
const CONSOLE_AGENT_ETC = "/etc/nox-console-agent";

const UrlList = z.array(z.string().url()).default([]);
const NetName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/);
const VmName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/);

const GlobalArgsSchema = z.object({
  worker: z.string().optional().describe(
    "The test host's worker name (informational)",
  ),
});

const NoxSchema = z.object({
  bootstrap: z.boolean().describe("nox-bootstrap is on this host"),
  consoleAgent: z.boolean().describe("nox's console agent is set up here"),
  urls: z.array(z.object({
    url: z.string(),
    reachable: z.boolean(),
    detail: z.string(),
  })),
  isolated: z.boolean().describe(`the ${ISOLATE_TABLE} nft table is loaded`),
  noxFree: z.boolean().describe(
    "nothing ties this host to nox and no given URL answers",
  ),
  checkedAt: z.string(),
});

const IsolateSchema = z.object({
  table: z.string(),
  addresses: z.array(z.string()),
  active: z.boolean(),
  updatedAt: z.string(),
});

const UnitPid = z.object({
  unit: z.string().nullable(),
  pid: z.number().describe("0: not running"),
});

const WatchSchema = z.object({
  targets: z.array(z.object({ name: z.string(), ip: z.string() })),
  pidsBefore: z.record(z.string(), UnitPid),
  startedAt: z.string(),
  stoppedAt: z.string().nullable(),
  results: z.array(z.object({
    name: z.string(),
    ip: z.string(),
    transmitted: z.number(),
    received: z.number(),
    lost: z.number(),
  })).nullable(),
  lostTotal: z.number().nullable(),
  pidsAfter: z.record(z.string(), UnitPid).nullable(),
  pidsUnchanged: z.boolean().nullable().describe(
    "every watched VM ran with the same VMM process before and after",
  ),
});
type WatchData = z.infer<typeof WatchSchema>;

const ProbeSchema = z.object({
  name: z.string(),
  ip: z.string(),
  transmitted: z.number(),
  received: z.number(),
  lossPct: z.number(),
  rttMinMs: z.number().nullable(),
  rttAvgMs: z.number().nullable(),
  rttMaxMs: z.number().nullable(),
  rttMdevMs: z.number().nullable(),
  /** Seconds waited for the first reply. */
  waitedS: z.number(),
  /** Where the pings were sent from: this host, or a guest (vsockSocket); absent before 2026.12.15.2. */
  from: z.enum(["host", "guest"]).optional(),
  probedAt: z.string(),
});

/**
 * How one connection ended. refused is the edge's own answer (403, or a TCP
 * connection closed without a byte); an edge that is down, or a backend that
 * didn't answer, is failed, so it never passes for a refusal.
 */
const Outcome = z.enum(["served", "refused", "failed"]);
type Outcome = z.infer<typeof Outcome>;

const ClientsSchema = z.object({
  name: z.string(),
  results: z.array(z.object({
    source: z.string(),
    /** One per host name asked for over HTTPS. */
    https: z.record(z.string(), Outcome),
    /** The published TCP port. */
    tcp: Outcome,
    detail: z.string(),
  })),
  checkedAt: z.string(),
});

const BreakSchema = z.object({
  network: z.string(),
  path: z.string(),
  broken: z.boolean(),
  updatedAt: z.string(),
});

const ResetSchema = z.object({
  moved: z.array(z.string()),
  resetAt: z.string(),
});

type Ctx = {
  globalArgs: z.infer<typeof GlobalArgsSchema>;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  /** For tests. */
  _runner?: Runner;
  /** For tests: a dir standing in for `/`. */
  _root?: string;
  /** For tests: how a host:port is probed. */
  _connect?: (host: string, port: number) => Promise<string | null>;
  /** For tests: how a name resolves. */
  _resolve?: (host: string) => Promise<string[]>;
  /** For tests: how probe waits. */
  _sleep?: (ms: number) => Promise<void>;
  /** For tests: how probe runs a command in a guest (nox-agent's exec). */
  _exec?: typeof agentExec;
};

const now = () => new Date().toISOString();
const at = (ctx: Ctx, p: string) => `${ctx._root ?? ""}${p}`;

function linux(): void {
  if (Deno.build.os !== "linux") {
    throw new Error(`testhost runs on a Linux test host, not ${Deno.build.os}`);
  }
}

/** host and port of a URL (the scheme's default port when it has none). */
export function hostPort(url: string): { host: string; port: number } {
  const u = new URL(url);
  const port = u.port
    ? Number(u.port)
    : u.protocol === "https:"
    ? 443
    : u.protocol === "http:"
    ? 80
    : NaN;
  if (!Number.isFinite(port)) throw new Error(`${url}: no port`);
  return { host: u.hostname.replace(/^\[|\]$/g, ""), port };
}

/** A TCP connect: null when it connects, else why not. */
async function tcpConnect(host: string, port: number): Promise<string | null> {
  let conn: Deno.TcpConn | null = null;
  const timeout = new Promise<string>((r) =>
    setTimeout(() => r("timed out after 5s"), 5000)
  );
  try {
    const r = await Promise.race([
      Deno.connect({ hostname: host, port }).then((c) => {
        conn = c;
        return null;
      }),
      timeout,
    ]);
    return r;
  } catch (err) {
    return (err as Error).message;
  } finally {
    try {
      (conn as Deno.TcpConn | null)?.close();
    } catch { /* closed */ }
  }
}

async function resolve(host: string): Promise<string[]> {
  if (/^[0-9.]+$/.test(host)) return [host];
  const ips = await Deno.resolveDns(host, "A").catch(() => [] as string[]);
  if (!ips.length) {
    // /etc/hosts names (Deno.resolveDns asks DNS only).
    const r = await denoRunner.run("getent", ["ahostsv4", host], {
      allowFailure: true,
    });
    for (const l of r.stdout.split("\n")) {
      const ip = l.trim().split(/\s+/)[0];
      if (ip && /^[0-9.]+$/.test(ip) && !ips.includes(ip)) ips.push(ip);
    }
  }
  return ips;
}

/** The isolate table: this host's traffic to `addresses` is refused. */
export function isolateRuleset(addresses: string[]): string {
  return `table inet ${ISOLATE_TABLE} {}\ndelete table inet ${ISOLATE_TABLE}\n` +
    `table inet ${ISOLATE_TABLE} {\n` +
    `  chain out {\n    type filter hook output priority 0; policy accept;\n` +
    `    ip daddr { ${addresses.join(", ")} } reject\n  }\n}\n`;
}

async function tableLoaded(runner: Runner): Promise<boolean> {
  return (await runner.run("nft", ["list", "table", "inet", ISOLATE_TABLE], {
    allowFailure: true,
  })).code === 0;
}

/**
 * ping for a guest without one (Ubuntu's minimal images have no iputils):
 * ICMP echo from python3 (cloud-init's, so it's there) on a raw socket, as
 * root. Arguments: ip, count, interval (s), wait (s, per reply). Prints ping's
 * summary lines ({@link pingSummary}, {@link pingRtt}); exits 1 when a reply
 * is missing, like ping.
 */
export const GUEST_PING = String
  .raw`import math, os, select, socket, struct, sys, time
ip, count, interval, wait = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
ident = os.getpid() & 0xFFFF
def csum(b):
    if len(b) % 2: b += b"\0"
    t = sum(struct.unpack("!%dH" % (len(b) // 2), b))
    t = (t >> 16) + (t & 0xFFFF); t += t >> 16
    return ~t & 0xFFFF
sent, rtts = {}, {}
start = time.monotonic(); nxt = start; seq = 0
while True:
    now = time.monotonic()
    if seq < count and now >= nxt:
        h = struct.pack("!BBHHH", 8, 0, 0, ident, seq) + b"swamp-e2e-probe!"
        h = h[:2] + struct.pack("!H", csum(h)) + h[4:]
        sent[seq] = time.monotonic(); s.sendto(h, (ip, 0)); seq += 1; nxt += interval
        continue
    end = nxt if seq < count else (max(sent.values()) + wait if sent else now)
    if seq >= count and (now >= end or len(rtts) == count): break
    r, _, _ = select.select([s], [], [], max(0.0, end - now))
    if not r: continue
    pkt, addr = s.recvfrom(2048)
    t = time.monotonic(); off = (pkt[0] & 0x0F) * 4
    typ, _, _, pid, sq = struct.unpack("!BBHHH", pkt[off:off + 8])
    if addr[0] == ip and typ == 0 and pid == ident and sq in sent and sq not in rtts and t - sent[sq] <= wait:
        rtts[sq] = (t - sent[sq]) * 1000
n = len(rtts)
print("%d packets transmitted, %d received, %g%% packet loss, time %dms" % (count, n, round((count - n) * 100.0 / count, 3), (time.monotonic() - start) * 1000))
if n:
    v = list(rtts.values()); a = sum(v) / n
    print("rtt min/avg/max/mdev = %.3f/%.3f/%.3f/%.3f ms" % (min(v), a, max(v), math.sqrt(sum((x - a) ** 2 for x in v) / n)))
sys.exit(0 if n == count else 1)
`;

/** Counts from ping's summary line (null without one). */
export function pingSummary(
  out: string,
): { transmitted: number; received: number } | null {
  const m = out.match(/(\d+) packets transmitted, (\d+) (?:packets )?received/);
  return m ? { transmitted: Number(m[1]), received: Number(m[2]) } : null;
}

/** ping's `rtt min/avg/max/mdev = a/b/c/d ms` line, in ms; null without one (no replies). */
export function pingRtt(
  out: string,
): { min: number; avg: number; max: number; mdev: number } | null {
  const m = out.match(
    /(?:rtt|round-trip) min\/avg\/max(?:\/mdev|\/stddev)? = ([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/([\d.]+))? ms/,
  );
  return m
    ? {
      min: Number(m[1]),
      avg: Number(m[2]),
      max: Number(m[3]),
      mdev: Number(m[4] ?? 0),
    }
    : null;
}

/** What the backend answers, so a reply is known to be its own. */
export const BACKEND_BODY = "swamp-e2e-backend";
const PROXY_V2 = [13, 10, 13, 10, 0, 13, 10, 81, 85, 73, 84, 10];

/** Whether these bytes hold a whole request head, after a PROXY v2 header if there is one. */
export function requestComplete(b: Uint8Array): boolean {
  let from = 0;
  if (b.length && PROXY_V2.every((x, i) => i >= b.length || b[i] === x)) {
    if (b.length < 16) return false;
    from = 16 + b[14] * 256 + b[15];
  }
  return new TextDecoder().decode(b.slice(from)).includes("\r\n\r\n");
}

/** A backend on loopback: answers every HTTP request with BACKEND_BODY, PROXY v2 or not. */
export function startBackend(port: number): { port: number; stop(): void } {
  const l = Deno.listen({ hostname: "127.0.0.1", port });
  const serve = async (c: Deno.TcpConn) => {
    try {
      let got = new Uint8Array();
      const buf = new Uint8Array(4096);
      while (!requestComplete(got)) {
        const n = await c.read(buf);
        if (n === null || got.length > 65536) return;
        got = new Uint8Array([...got, ...buf.subarray(0, n)]);
      }
      const reply = new TextEncoder().encode(
        `HTTP/1.1 200 OK\r\nContent-Length: ${BACKEND_BODY.length}\r\nConnection: close\r\n\r\n${BACKEND_BODY}`,
      );
      for (let o = 0; o < reply.length;) o += await c.write(reply.subarray(o));
    } catch {
      /* the client went away */
    } finally {
      try {
        c.close();
      } catch { /* closed */ }
    }
  };
  (async () => {
    try {
      for await (const c of l) serve(c);
    } catch { /* stopped */ }
  })();
  return { port: (l.addr as Deno.NetAddr).port, stop: () => l.close() };
}

/** Reads curl's exit code and its output (the body, then the status on a line of its own). */
export function clientOutcome(
  kind: "https" | "tcp",
  code: number,
  stdout: string,
): Outcome {
  const at = stdout.lastIndexOf("\n");
  const body = stdout.slice(0, Math.max(at, 0));
  const status = stdout.slice(at + 1).trim();
  if (code === 0 && status === "200" && body === BACKEND_BODY) return "served";
  if (kind === "https") {
    return code === 0 && status === "403" ? "refused" : "failed";
  }
  // 52: closed without a byte; 56: reset. Nobody listening is 7, a timeout 28.
  return code === 52 || code === 56 ? "refused" : "failed";
}

/** The transient unit pinging one target. */
export function pingUnit(name: string): string {
  return `e2e-ping-${name.replace(/[^A-Za-z0-9-]/g, "-")}`;
}

const pingLog = (ctx: Ctx, name: string) =>
  at(ctx, `/run/${pingUnit(name)}.log`);

/** A VM's VMM process: the main PID of whichever of its units runs. */
async function vmPid(
  runner: Runner,
  vm: string,
): Promise<z.infer<typeof UnitPid>> {
  for (const unit of [`vm@${vm}.service`, `nox-vm@${vm}.service`]) {
    const r = await runner.run(
      "systemctl",
      ["show", "-p", "MainPID", "--value", unit],
      { allowFailure: true },
    );
    const pid = Number(r.stdout.trim());
    if (r.code === 0 && pid > 0) return { unit, pid };
  }
  return { unit: null, pid: 0 };
}

async function pids(
  runner: Runner,
  vms: string[],
): Promise<Record<string, z.infer<typeof UnitPid>>> {
  const out: Record<string, z.infer<typeof UnitPid>> = {};
  for (const vm of vms) out[vm] = await vmPid(runner, vm);
  return out;
}

/** Whether every VM kept its VMM process (and had one). */
export function samePids(
  before: Record<string, { pid: number }>,
  after: Record<string, { pid: number }>,
): boolean {
  const vms = Object.keys(before);
  return vms.length > 0 &&
    vms.every((v) => before[v].pid > 0 && after[v]?.pid === before[v].pid);
}

/** Where `breakMove` puts its file: the network's new unit drop-in dir. */
export function breakPath(network: string, unitDir = "/etc/systemd/system") {
  return `${unitDir}/vm-net@${network}.service.d`;
}

async function lstatOr(p: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(p);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

async function dirEntries(p: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(p)) out.push(e.name);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return out.sort();
}

/**
 * What stops an old-layout reset: VM or network units, VM dirs or network
 * dirs (empty: none, the host can be reset).
 */
export async function resetBlockers(root = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await dirEntries(`${root}/etc/systemd/system`)) {
    if (/^(nox-)?vm@.+\.service\.d$/.test(e)) out.push(`VM unit ${e}`);
    if (/^(nox|vm)-net@.+\.service\.d$/.test(e)) out.push(`network unit ${e}`);
  }
  for (const d of ["/var/lib/vm", "/var/lib/nox"]) {
    // A moved host's old path is a symlink to its new one: read each dir once.
    if ((await lstatOr(`${root}${d}`))?.isSymlink) continue;
    for (const e of await dirEntries(`${root}${d}/vms`)) {
      if (!e.startsWith(".")) out.push(`VM dir ${d}/vms/${e}`);
    }
    for (const e of await dirEntries(`${root}${d}/networks`)) {
      if (!e.startsWith(".")) out.push(`network dir ${d}/networks/${e}`);
    }
  }
  return [...new Set(out)];
}

/**
 * Undo a host move on an empty host: each moved dir renamed back (its
 * symlink at the old path removed first), a new path that only links to the
 * old one removed, the sysctl file back to its old name, host.json's
 * storageDir back, and vm's unit templates removed.
 */
export async function resetOldLayout(root = ""): Promise<string[]> {
  const moved: string[] = [];
  for (
    const [oldP, newP] of [["/var/lib/nox", "/var/lib/vm"], [
      "/opt/nox",
      "/opt/vm",
    ]]
  ) {
    const o = await lstatOr(root + oldP), n = await lstatOr(root + newP);
    if (n?.isSymlink) {
      // Linked (the old dir couldn't be renamed): the new name only points at it.
      await Deno.remove(root + newP);
      moved.push(`${newP} (a link to ${oldP}) removed`);
      continue;
    }
    if (!n) continue;
    if (o && !o.isSymlink) {
      throw new Error(`both ${oldP} and ${newP} are real dirs; not resetting`);
    }
    if (o) await Deno.remove(root + oldP);
    await Deno.rename(root + newP, root + oldP);
    moved.push(`${newP} → ${oldP}`);
  }
  const sNew = `${root}/etc/sysctl.d/90-vm.conf`,
    sOld = `${root}/etc/sysctl.d/90-nox.conf`;
  if ((await pathExists(sNew)) && !(await pathExists(sOld))) {
    await Deno.rename(sNew, sOld);
    moved.push("/etc/sysctl.d/90-vm.conf → 90-nox.conf");
  }
  const hj = `${root}/var/lib/nox/host.json`;
  try {
    const j = JSON.parse(await Deno.readTextFile(hj));
    if (
      typeof j.storageDir === "string" && j.storageDir.startsWith("/var/lib/vm")
    ) {
      j.storageDir = "/var/lib/nox" + j.storageDir.slice("/var/lib/vm".length);
      await Deno.writeTextFile(hj, JSON.stringify(j, null, 2) + "\n");
      moved.push(`host.json storageDir → ${j.storageDir}`);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  for (const t of ["vm@.service", "vm-net@.service"]) {
    const p = `${root}/etc/systemd/system/${t}`;
    if (await pathExists(p)) {
      await Deno.remove(p);
      moved.push(`${t} removed`);
    }
  }
  return moved;
}

/** testhost behavior definition. */
export const behavior = {
  type: "@ehazlett/e2e/testhost",
  version: "2026.12.27.1",
  upgrades: [
    {
      toVersion: "2026.12.12.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.1",
      description:
        "Adds probe (round-trip times and loss to a guest, for the QoS suite); arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.2",
      description:
        "probe can ping from inside a guest (vsockSocket, through its nox-agent), for the QoS suite's path rules; probes record from (host or guest); arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.27.1",
      description:
        "Adds clients (who an edge on this host serves and refuses, by source address), for the access rules suite; arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    nox: {
      description: "Whether this host can reach a nox server",
      schema: NoxSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    isolate: {
      description: "The nft table blocking this host's traffic to nox",
      schema: IsolateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    watch: {
      description:
        "Pings to guests and their VMM processes across a change on this host",
      schema: WatchSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    probe: {
      description:
        "Round-trip times and loss from this host to a guest (instance probe-<name>)",
      schema: ProbeSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    clients: {
      description:
        "Who an edge on this host served and refused, by source address (instance clients-<name>)",
      schema: ClientsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    break: {
      description: "A network move made to fail",
      schema: BreakSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    reset: {
      description: "What an old-layout reset moved back",
      schema: ResetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    noxCheck: {
      description:
        "Whether this host can reach nox: nox-bootstrap or nox's console agent on it, and a TCP connect to each given URL. Writes nox; noxFree is the answer.",
      arguments: z.object({ urls: UrlList }),
      execute: async (args: { urls: string[] }, ctx: Ctx) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const connect = ctx._connect ?? tcpConnect;
        const bootstrap = await pathExists(at(ctx, NOX_BOOTSTRAP));
        const consoleAgent = await pathExists(at(ctx, CONSOLE_AGENT_ETC));
        const urls = [];
        for (const url of args.urls) {
          const { host, port } = hostPort(url);
          const err = await connect(host, port);
          urls.push({
            url,
            reachable: err === null,
            detail: err ?? `connected to ${host}:${port}`,
          });
        }
        const data = {
          bootstrap,
          consoleAgent,
          urls,
          isolated: await tableLoaded(runner),
          noxFree: !bootstrap && !consoleAgent &&
            urls.every((u) => !u.reachable),
          checkedAt: now(),
        };
        ctx.logger.info("nox reachable from here: {r}", {
          r: data.noxFree ? "no" : "yes",
        });
        return { dataHandles: [await ctx.writeResource("nox", "nox", data)] };
      },
    },
    isolate: {
      description:
        `Refuse this host's traffic to the given URLs' addresses (nft table inet ${ISOLATE_TABLE}, replaced whole each time). release takes it away.`,
      arguments: z.object({ urls: z.array(z.string().url()).min(1) }),
      execute: async (args: { urls: string[] }, ctx: Ctx) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const res = ctx._resolve ?? resolve;
        const addresses: string[] = [];
        for (const url of args.urls) {
          const { host } = hostPort(url);
          const ips = await res(host);
          if (!ips.length) throw new Error(`${host} doesn't resolve here`);
          for (const ip of ips) if (!addresses.includes(ip)) addresses.push(ip);
        }
        await runner.run("nft", ["-f", "-"], {
          stdin: isolateRuleset(addresses),
        });
        ctx.logger.info("Refusing traffic to {a}", { a: addresses.join(", ") });
        return {
          dataHandles: [
            await ctx.writeResource("isolate", "isolate", {
              table: ISOLATE_TABLE,
              addresses,
              active: true,
              updatedAt: now(),
            }),
          ],
        };
      },
    },
    release: {
      description: `Take isolate's nft table away (nothing to do without one)`,
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        if (await tableLoaded(runner)) {
          await runner.run("nft", ["delete", "table", "inet", ISOLATE_TABLE]);
        }
        return {
          dataHandles: [
            await ctx.writeResource("isolate", "isolate", {
              table: ISOLATE_TABLE,
              addresses: [],
              active: false,
              updatedAt: now(),
            }),
          ],
        };
      },
    },
    watch: {
      description:
        "Start pinging each target from this host (a transient unit e2e-ping-<name> each, 5 a second) and record each VM's VMM process. watchStop ends it and reports.",
      arguments: z.object({
        targets: z.array(z.object({
          name: z.string().regex(/^[A-Za-z0-9-]{1,40}$/),
          ip: z.string().regex(/^[0-9.]+$/),
        })),
        vms: z.array(VmName).default([]),
      }),
      execute: async (
        args: { targets: { name: string; ip: string }[]; vms: string[] },
        ctx: Ctx,
      ) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        for (const t of args.targets) {
          const unit = pingUnit(t.name);
          await runner.run("systemctl", ["stop", unit], { allowFailure: true });
          await runner.run("systemctl", ["reset-failed", unit], {
            allowFailure: true,
          });
          await runner.run("systemd-run", [
            `--unit=${unit}`,
            "--collect",
            `--property=StandardOutput=truncate:${pingLog(ctx, t.name)}`,
            "--property=KillSignal=SIGINT",
            "ping",
            "-n",
            "-i",
            "0.2",
            t.ip,
          ]);
        }
        const data: WatchData = {
          targets: args.targets,
          pidsBefore: await pids(runner, args.vms),
          startedAt: now(),
          stoppedAt: null,
          results: null,
          lostTotal: null,
          pidsAfter: null,
          pidsUnchanged: null,
        };
        return {
          dataHandles: [await ctx.writeResource("watch", "watch", data)],
        };
      },
    },
    watchStop: {
      description:
        "End watch's pings and report: per target transmitted, received, lost (lostTotal), and whether each VM kept its VMM process (pidsUnchanged)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const w = (await ctx.readResource("watch")) as WatchData | null;
        if (!w) throw new Error("no watch to stop (run watch first)");
        const results = [];
        for (const t of w.targets) {
          const unit = pingUnit(t.name);
          // SIGINT: ping prints its summary and exits.
          await runner.run("systemctl", ["stop", unit], { allowFailure: true });
          let s = null;
          for (let i = 0; i < 20 && !s; i++) {
            s = pingSummary(
              await Deno.readTextFile(pingLog(ctx, t.name)).catch(() => ""),
            );
            if (!s) await new Promise((r) => setTimeout(r, 250));
          }
          if (!s) {
            throw new Error(
              `${unit}: no ping summary in ${
                pingLog(ctx, t.name)
              } (did watch start it?)`,
            );
          }
          results.push({
            name: t.name,
            ip: t.ip,
            ...s,
            lost: s.transmitted - s.received,
          });
        }
        const pidsAfter = await pids(runner, Object.keys(w.pidsBefore));
        const data: WatchData = {
          ...w,
          stoppedAt: now(),
          results,
          lostTotal: results.reduce((n, r) => n + r.lost, 0),
          pidsAfter,
          pidsUnchanged: samePids(w.pidsBefore, pidsAfter),
        };
        ctx.logger.info("{lost} pings lost; VMM processes unchanged: {same}", {
          lost: data.lostTotal,
          same: data.pidsUnchanged,
        });
        return {
          dataHandles: [await ctx.writeResource("watch", "watch", data)],
        };
      },
    },
    probe: {
      description:
        "Ping a guest from this host (or, with vsockSocket, from inside another guest on it, through its nox-agent): first wait (up to waitSeconds) for it to answer, then send count pings interval seconds apart and record round-trip times and loss as probe-<name>. Fails only when the guest never answered.",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
        ip: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/),
        count: z.number().int().min(1).max(5000).default(100),
        interval: z.number().min(0.01).max(5).default(0.05),
        waitSeconds: z.number().int().min(0).max(900).default(180),
        vsockSocket: z.string().default("").describe(
          "Empty: ping from this host. Otherwise the vsock socket of a guest on this host (its vm record's vsockSocket) to ping from, through its nox-agent (exec)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          ip: string;
          count: number;
          interval: number;
          waitSeconds: number;
          vsockSocket?: string;
        },
        ctx: Ctx,
      ) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const sock = args.vsockSocket ?? "";
        const exec = ctx._exec ?? agentExec;
        // From the host, or from inside a guest (as root, no terminal).
        const ping = async (count: number, interval: number, wait: number) => {
          if (!sock) {
            return await runner.run("ping", [
              "-n",
              "-q",
              "-c",
              String(count),
              ...(count > 1 ? ["-i", String(interval)] : []),
              "-W",
              String(wait),
              args.ip,
            ], { allowFailure: true });
          }
          const r = await exec(sock, [
            "python3",
            "-c",
            GUEST_PING,
            args.ip,
            String(count),
            String(interval),
            String(wait),
          ], {
            timeoutSeconds: Math.ceil(count * interval + wait) + 30,
            maxStdout: 1 << 20,
          });
          if (r.error) throw new Error(`ping in the guest: ${r.error}`);
          return {
            code: r.code,
            stdout: new TextDecoder().decode(r.stdout),
            stderr: r.stderr,
          };
        };
        const sleep = ctx._sleep ??
          ((ms: number) => new Promise((r) => setTimeout(r, ms)));
        const started = Date.now();
        let up = false;
        /** Why the last try failed, for the error. */
        let last = "";
        for (let i = 0; i <= args.waitSeconds && !up; i++) {
          // A guest's agent may not be answering yet either: keep waiting.
          up = await ping(1, 1, 1)
            .then((r) => {
              last = (r.stderr || r.stdout).trim().split("\n").pop() ?? "";
              return r.code === 0;
            }, (e: Error) => {
              last = e.message;
              return false;
            });
          if (!up && i < args.waitSeconds) await sleep(1000);
        }
        if (!up) {
          throw new Error(
            `${args.ip} didn't answer a ping${
              sock ? " from the guest" : ""
            } in ${args.waitSeconds} s${last ? ` (last: ${last})` : ""}`,
          );
        }
        const waitedS = Math.round((Date.now() - started) / 1000);
        // Exit 1 when some replies are missing: that's what's measured.
        const r = await ping(args.count, args.interval, 2);
        const sum = pingSummary(r.stdout);
        if (!sum) {
          throw new Error(
            `ping ${args.ip}: no summary (${(r.stderr || r.stdout).trim()})`,
          );
        }
        const rtt = pingRtt(r.stdout);
        const data = {
          name: args.name,
          ip: args.ip,
          from: sock ? "guest" : "host",
          ...sum,
          lossPct: sum.transmitted
            ? Math.round(
              (1 - sum.received / sum.transmitted) * 10000,
            ) / 100
            : 100,
          rttMinMs: rtt?.min ?? null,
          rttAvgMs: rtt?.avg ?? null,
          rttMaxMs: rtt?.max ?? null,
          rttMdevMs: rtt?.mdev ?? null,
          waitedS,
          probedAt: now(),
        };
        ctx.logger.info(
          "{name} ({ip}, from the {from}): {loss}% lost, rtt avg {avg} ms (mdev {mdev})",
          {
            name: args.name,
            ip: args.ip,
            from: data.from,
            loss: data.lossPct,
            avg: data.rttAvgMs,
            mdev: data.rttMdevMs,
          },
        );
        return {
          dataHandles: [
            await ctx.writeResource("probe", `probe-${args.name}`, data),
          ],
        };
      },
    },
    clients: {
      description:
        "Connect to an edge on this host from each source address: over HTTPS to each host name, and to a published TCP port. A small backend answers on 127.0.0.1:backendPort meanwhile, where the edge's routes and port must lead. Records served, refused or failed for each as clients-<name>.",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
        sources: z.array(z.string().regex(/^127(\.\d{1,3}){3}$/)).min(1).max(
          20,
        ).describe("Loopback addresses to connect from, such as 127.0.0.2"),
        hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/)).min(1)
          .max(10).describe("Host names routed to the backend"),
        httpsPort: z.number().int().min(1).max(65535),
        tcpPort: z.number().int().min(1).max(65535).describe(
          "The published port relayed to the backend",
        ),
        backendPort: z.number().int().min(1).max(65535),
      }),
      execute: async (
        args: {
          name: string;
          sources: string[];
          hosts: string[];
          httpsPort: number;
          tcpPort: number;
          backendPort: number;
        },
        ctx: Ctx,
      ) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const backend = startBackend(args.backendPort);
        const results: z.infer<typeof ClientsSchema>["results"] = [];
        try {
          const curl = async (
            kind: "https" | "tcp",
            source: string,
            rest: string[],
          ) => {
            const r = await runner.run("curl", [
              "-sS",
              "--noproxy",
              "*",
              "--max-time",
              "15",
              "--interface",
              source,
              "-w",
              "\n%{http_code}",
              ...rest,
            ], { allowFailure: true });
            return {
              outcome: clientOutcome(kind, r.code, r.stdout),
              detail: `${kind} exit ${r.code} status ${
                r.stdout.slice(r.stdout.lastIndexOf("\n") + 1).trim()
              }${r.stderr.trim() ? ` (${r.stderr.trim()})` : ""}`,
            };
          };
          for (const source of args.sources) {
            const https: Record<string, Outcome> = {};
            const detail: string[] = [];
            for (const host of args.hosts) {
              // The certificate is a test CA's; the gateway suite checks who issued it.
              const r = await curl("https", source, [
                "--insecure",
                "--resolve",
                `${host}:${args.httpsPort}:127.0.0.1`,
                `https://${host}:${args.httpsPort}/`,
              ]);
              https[host] = r.outcome;
              detail.push(r.detail);
            }
            const t = await curl("tcp", source, [
              `http://127.0.0.1:${args.tcpPort}/`,
            ]);
            detail.push(t.detail);
            results.push({
              source,
              https,
              tcp: t.outcome,
              detail: detail.join("; "),
            });
            ctx.logger.info("{source}: https {https}, tcp {tcp}", {
              source,
              https: Object.values(https).join(" "),
              tcp: t.outcome,
            });
          }
        } finally {
          backend.stop();
        }
        return {
          dataHandles: [
            await ctx.writeResource("clients", `clients-${args.name}`, {
              name: args.name,
              results,
              checkedAt: now(),
            }),
          ],
        };
      },
    },
    breakMove: {
      description:
        "Make a NAT network's host move fail part way: a file where its new unit drop-in dir (vm-net@<net>.service.d) goes, so the move fails after its bridge rename and table swap and is undone. unbreakMove removes it.",
      arguments: z.object({ network: NetName }),
      execute: async (args: { network: string }, ctx: Ctx) => {
        linux();
        const p = at(ctx, breakPath(args.network));
        if (await lstatOr(p)) {
          throw new Error(
            `${p} exists; ${args.network} may have moved already`,
          );
        }
        await Deno.writeTextFile(p, BREAK_MARKER);
        return {
          dataHandles: [
            await ctx.writeResource("break", "break", {
              network: args.network,
              path: p,
              broken: true,
              updatedAt: now(),
            }),
          ],
        };
      },
    },
    unbreakMove: {
      description: "Remove breakMove's file (only that file)",
      arguments: z.object({ network: NetName }),
      execute: async (args: { network: string }, ctx: Ctx) => {
        linux();
        const p = at(ctx, breakPath(args.network));
        const st = await lstatOr(p);
        if (st?.isFile) {
          if ((await Deno.readTextFile(p)) !== BREAK_MARKER) {
            throw new Error(`${p} isn't breakMove's file; left alone`);
          }
          await Deno.remove(p);
        }
        return {
          dataHandles: [
            await ctx.writeResource("break", "break", {
              network: args.network,
              path: p,
              broken: false,
              updatedAt: now(),
            }),
          ],
        };
      },
    },
    resetOldLayout: {
      description:
        "Put an empty host (no VM or network units, VM or network dirs) back on the names from before vm's own: /var/lib/vm and /opt/vm renamed back to /var/lib/nox and /opt/nox (their symlinks removed), 90-vm.conf back to 90-nox.conf, host.json's storageDir back, vm@/vm-net@ templates removed. Refused on a host with any VM or network.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        linux();
        const runner = ctx._runner ?? denoRunner;
        const blockers = await resetBlockers(ctx._root ?? "");
        if (blockers.length) {
          throw new Error(
            `not resetting a host that still has: ${blockers.join(", ")}`,
          );
        }
        const moved = await resetOldLayout(ctx._root ?? "");
        await runner.run("systemctl", ["daemon-reload"]);
        ctx.logger.info("Reset: {m}", {
          m: moved.join("; ") || "nothing to do",
        });
        return {
          dataHandles: [
            await ctx.writeResource("reset", "reset", {
              moved,
              resetAt: now(),
            }),
          ],
        };
      },
    },
  },
};
