/**
 * Talk to nox-agent in a guest over the VM's hybrid vsock socket (on this
 * host): cloud-hypervisor's "CONNECT <port>" handshake, then nox-agent's one
 * JSON request line → one JSON reply line (for exec, then frames until the
 * command's exit).
 *
 * @module
 */
import type { Runner } from "./exec.ts";

/** nox-agent's vsock port in the guest. */
export const AGENT_VSOCK_PORT = 6620;

export interface AgentReply {
  ok: boolean;
  error?: string;
  version?: string;
  hostname?: string;
  os?: string;
  /** hello: the running binary's SHA-256 and a staged update's. */
  sha256?: string;
  staged?: string;
  /** trim: what fstrim reported. */
  output?: string;
  /** hello: what the agent can do (newer agents): "trim", "setip", "gateway", "exec", "unstage". */
  caps?: string[];
}

/** Move the guest's address (a VM that changed networks on migration). */
export async function agentSetIp(
  socket: string,
  net: { old: string; new: string; prefix: number; gateway: string },
): Promise<AgentReply> {
  return await agentRequest(socket, { op: "setip", net }, 30_000);
}

/** Read one '\n'-terminated line (bounded). */
async function readLine(
  conn: Deno.Conn,
  max = 16384,
): Promise<{ line: string; rest: Uint8Array }> {
  let buf = new Uint8Array(0);
  const chunk = new Uint8Array(4096);
  for (;;) {
    const n = await conn.read(chunk);
    if (n === null) throw new Error("connection closed");
    const next = new Uint8Array(buf.length + n);
    next.set(buf);
    next.set(chunk.subarray(0, n), buf.length);
    buf = next;
    const nl = buf.indexOf(10);
    if (nl >= 0) {
      return {
        line: new TextDecoder().decode(buf.subarray(0, nl)),
        rest: buf.slice(nl + 1),
      };
    }
    if (buf.length > max) throw new Error("line too long");
  }
}

/**
 * Send one request to nox-agent and return its reply. Throws when the socket
 * is missing, the agent isn't answering, or it doesn't reply in `timeoutMs`.
 */
export async function agentRequest(
  socket: string,
  req: Record<string, unknown>,
  timeoutMs = 10_000,
  body?: Uint8Array,
): Promise<AgentReply> {
  const conn = await Deno.connect({ transport: "unix", path: socket });
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  try {
    await conn.write(new TextEncoder().encode(`CONNECT ${AGENT_VSOCK_PORT}\n`));
    const hs = await readLine(conn);
    if (!hs.line.startsWith("OK ")) {
      throw new Error(`vsock handshake: ${hs.line}`);
    }
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    if (body) {
      for (let off = 0; off < body.length;) {
        off += await conn.write(body.subarray(off));
      }
    }
    const r = await readLine(conn);
    return JSON.parse(r.line) as AgentReply;
  } catch (err) {
    if (
      err instanceof Deno.errors.BadResource ||
      err instanceof Deno.errors.Interrupted
    ) {
      throw new Error("nox-agent did not answer in time");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

/**
 * Read a small file in the guest (nox-agent's get, as root). Null when it doesn't exist;
 * throws when the agent can't (too old for get, not answering, the file too big).
 */
export async function agentGetFile(
  socket: string,
  path: string,
  maxSize = 65536,
  timeoutMs = 5_000,
): Promise<string | null> {
  const conn = await Deno.connect({ transport: "unix", path: socket });
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  try {
    await conn.write(new TextEncoder().encode(`CONNECT ${AGENT_VSOCK_PORT}\n`));
    const hs = await readLine(conn);
    if (!hs.line.startsWith("OK ")) {
      throw new Error(`vsock handshake: ${hs.line}`);
    }
    await conn.write(
      new TextEncoder().encode(
        JSON.stringify({ op: "get", path, maxSize }) + "\n",
      ),
    );
    const r = await readLine(conn);
    const reply = JSON.parse(r.line) as AgentReply & { size?: number };
    if (!reply.ok) {
      if (/no such file|not exist/i.test(reply.error ?? "")) return null;
      throw new Error(reply.error ?? "get failed");
    }
    const size = reply.size ?? 0;
    let buf = r.rest;
    const chunk = new Uint8Array(16384);
    while (buf.length < size) {
      const n = await conn.read(chunk);
      if (n === null) throw new Error("connection closed");
      const next = new Uint8Array(buf.length + n);
      next.set(buf);
      next.set(chunk.subarray(0, n), buf.length);
      buf = next;
    }
    return new TextDecoder().decode(buf.subarray(0, size));
  } catch (err) {
    if (
      err instanceof Deno.errors.BadResource ||
      err instanceof Deno.errors.Interrupted
    ) throw new Error("nox-agent did not answer in time");
    throw err;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

/** nox-agent's frame types (guest/nox-agent/proto): [type u8][length u32 big-endian][payload]. */
export const FRAME = {
  data: 0x00,
  exit: 0x02,
  ping: 0x03,
  stderr: 0x04,
} as const;
/** The largest frame payload nox-agent sends. */
const MAX_FRAME = 1 << 20;
/** How much of an exec's stderr is kept. */
const MAX_STDERR = 64 << 10;

/** How an exec ended (nox-agent's Exit frame) and what it wrote. */
export interface ExecResult {
  code: number;
  /** The signal that ended it, when one did ("killed"). */
  signal: string | null;
  /** The guest's timeout killed it. */
  timedOut: boolean;
  /** Why the agent couldn't wait for it. */
  error: string | null;
  stdout: Uint8Array;
  /** At most 64 KiB of it. */
  stderr: string;
}

export interface ExecOptions {
  /** The guest kills the command after this long. */
  timeoutSeconds: number;
  /** Stop and throw once stdout passes this many bytes. */
  maxStdout: number;
  /** The host gives up after this long, whatever the guest does (default: the guest's timeout + 30 s). */
  deadlineMs?: number;
}

/**
 * Run argv in the guest as root without a terminal (nox-agent's exec op, cap
 * "exec") and collect its output. Throws when the agent refuses, the
 * connection ends before the exit frame (so a partial stdout is never
 * returned), stdout passes `maxStdout`, or nothing finishes by the deadline:
 * the host's end of vsock doesn't close when the guest reboots, so the
 * deadline is always finite.
 */
export async function agentExec(
  socket: string,
  argv: string[],
  opts: ExecOptions,
): Promise<ExecResult> {
  const deadlineMs = opts.deadlineMs ?? opts.timeoutSeconds * 1000 + 30_000;
  const what = argv.slice(0, 2).map((a) => a.split("/").pop()).join(" ");
  const conn = await Deno.connect({ transport: "unix", path: socket });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    try {
      conn.close();
    } catch { /* closed */ }
  }, deadlineMs);
  try {
    await conn.write(new TextEncoder().encode(`CONNECT ${AGENT_VSOCK_PORT}\n`));
    const hs = await readLine(conn);
    if (!hs.line.startsWith("OK ")) {
      throw new Error(`vsock handshake: ${hs.line}`);
    }
    const req = {
      op: "exec",
      argv,
      ...(opts.timeoutSeconds > 0 ? { timeout: opts.timeoutSeconds } : {}),
    };
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    const r = await readLine(conn);
    let reply: AgentReply;
    try {
      reply = JSON.parse(r.line) as AgentReply;
    } catch {
      throw new Error(
        `nox-agent's reply to exec isn't JSON: ${r.line.slice(0, 200)}`,
      );
    }
    if (!reply.ok) {
      throw new Error(
        `nox-agent refused to run ${what}: ${reply.error ?? "no reason given"}`,
      );
    }

    // Frames follow; the bytes already read past the reply line are the first of them.
    let buf = new Uint8Array(Math.max(64 << 10, r.rest.length));
    buf.set(r.rest);
    let start = 0, end = r.rest.length;
    const need = async (n: number): Promise<boolean> => {
      while (end - start < n) {
        if (start > 0) {
          buf.copyWithin(0, start, end);
          end -= start;
          start = 0;
        }
        if (buf.length < n || buf.length - end < 4096) {
          const next = new Uint8Array(Math.max(n, buf.length * 2));
          next.set(buf.subarray(0, end));
          buf = next;
        }
        const got = await conn.read(buf.subarray(end));
        if (got === null) return false;
        end += got;
      }
      return true;
    };
    const out: Uint8Array[] = [];
    let outLen = 0;
    const err: Uint8Array[] = [];
    let errLen = 0;
    for (;;) {
      if (!(await need(5))) {
        throw new Error(
          `nox-agent closed the connection before ${what} finished`,
        );
      }
      const type = buf[start];
      const len = new DataView(buf.buffer, buf.byteOffset + start + 1, 4)
        .getUint32(0);
      if (len > MAX_FRAME) {
        throw new Error(`nox-agent sent a frame too large (${len} bytes)`);
      }
      if (!(await need(5 + len))) {
        throw new Error(
          `nox-agent closed the connection before ${what} finished`,
        );
      }
      const payload = buf.slice(start + 5, start + 5 + len);
      start += 5 + len;
      if (type === FRAME.data) {
        outLen += len;
        if (outLen > opts.maxStdout) {
          throw new Error(
            `${what}'s output is too large (over ${opts.maxStdout} bytes)`,
          );
        }
        out.push(payload);
      } else if (type === FRAME.stderr) {
        if (errLen < MAX_STDERR) {
          const keep = payload.subarray(0, MAX_STDERR - errLen);
          err.push(keep);
          errLen += keep.length;
        }
      } else if (type === FRAME.exit) {
        let ex: {
          code?: number;
          signal?: string;
          timedOut?: boolean;
          error?: string;
        };
        try {
          ex = JSON.parse(new TextDecoder().decode(payload));
        } catch {
          throw new Error(`nox-agent's exit frame isn't JSON`);
        }
        return {
          code: typeof ex.code === "number" ? ex.code : -1,
          signal: ex.signal || null,
          timedOut: ex.timedOut === true,
          error: ex.error || null,
          stdout: concat(out, outLen),
          stderr: new TextDecoder().decode(concat(err, errLen)),
        };
      }
      // Pings (and frame types this doesn't know) carry nothing to keep.
    }
  } catch (e) {
    if (expired) {
      throw new Error(
        `nox-agent didn't finish ${what} in ${
          Math.round(deadlineMs / 100) / 10
        } s`,
      );
    }
    if (
      e instanceof Deno.errors.BadResource ||
      e instanceof Deno.errors.Interrupted
    ) throw new Error("nox-agent did not answer in time");
    throw e;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

function concat(parts: Uint8Array[], len: number): Uint8Array {
  const b = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    b.set(p, off);
    off += p.length;
  }
  return b;
}

/** Write a file in the guest atomically through nox-agent's put (its directory must exist). */
export async function agentPutFile(
  socket: string,
  path: string,
  content: string,
  opts: { mode: number; owner?: string },
  timeoutMs = 10_000,
): Promise<void> {
  const body = new TextEncoder().encode(content);
  const sha = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", body)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const r = await agentRequest(
    socket,
    {
      op: "put",
      path,
      size: body.length,
      sha256: sha,
      mode: opts.mode,
      ...(opts.owner ? { owner: opts.owner } : {}),
    },
    timeoutMs,
    body,
  );
  if (!r.ok) throw new Error(`put ${path}: ${r.error ?? "failed"}`);
}

/** A guest user's home, from the guest's /etc/passwd through nox-agent (null: no such user). */
export async function agentHomeOf(
  socket: string,
  user: string,
): Promise<string | null> {
  if (user === "root") return "/root";
  const passwd = (await agentGetFile(socket, "/etc/passwd", 1 << 20)) ?? "";
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f[0] === user && f[5]) return f[5];
  }
  return null;
}

/** Ask nox-agent to run an action (sync, reboot, poweroff, trim); true when it accepted. */
export async function agentRun(
  socket: string,
  cmd: "sync" | "reboot" | "poweroff" | "trim",
  timeoutMs?: number,
): Promise<AgentReply> {
  return await agentRequest(socket, { op: "run", cmd }, timeoutMs);
}

/** The VM's agent as the host sees it (recorded in VM data). */
export interface AgentState {
  version: string;
  sha256: string;
  /** An update waiting for the agent's next start (the guest's next boot), or null. */
  staged: string | null;
  /** The running agent is the host's current build. */
  current: boolean;
}

async function sha256Hex(b: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** This host's nox-agent, the copy its VMs get. */
export interface HostAgent {
  bytes: Uint8Array<ArrayBuffer>;
  sha256: string;
  /** What `nox-agent version` printed, or null when it couldn't say. */
  version: string | null;
}

type Log = (msg: string, props: Record<string, unknown>) => void;

/** How often a copy that is replaced while it is read is tried again. */
const HOST_AGENT_TRIES = 5;

/**
 * Read this host's nox-agent and its version. Null when there is none, or when
 * it couldn't be read. An update on this host can replace the file at any
 * moment (always by renaming a new one over it), so the version counts only
 * when the path still is the open file afterwards. lb/load-balancer.ts's
 * openGateway and readOpen do the same for nox-gateway: keep the two alike.
 */
export async function readHostAgent(
  runner: Runner,
  path: string,
  log: Log,
): Promise<HostAgent | null> {
  try {
    for (let i = 0; i < HOST_AGENT_TRIES; i++) {
      using file = await Deno.open(path, { read: true });
      let version: string | null = null;
      let failed = "it printed nothing";
      try {
        version = (await runner.run(path, ["version"], {
          signal: AbortSignal.timeout(10_000),
        })).stdout.trim() || null;
      } catch (err) {
        failed = String((err as Error).message ?? err);
      }
      const opened = await file.stat();
      const now = await Deno.stat(path);
      if (opened.dev !== now.dev || opened.ino !== now.ino) continue;
      if (version === null) {
        log(
          "Couldn't read the version of this host's nox-agent, so no update is staged or dropped: {err}",
          { err: failed },
        );
      }
      const bytes = new Uint8Array(opened.size);
      for (let off = 0; off < bytes.length;) {
        const n = await file.read(bytes.subarray(off));
        if (n === null) throw new Error("it got shorter while it was read");
        off += n;
      }
      return { bytes, sha256: await sha256Hex(bytes), version };
    }
    throw new Error(
      `it keeps being replaced while its version is read (${HOST_AGENT_TRIES} tries)`,
    );
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      log("Couldn't read this host's nox-agent: {err}", {
        err: String((err as Error).message ?? err),
      });
    }
    return null;
  }
}

/**
 * The build number in a nox-agent version, "<number>-src-<hash>" as nox's
 * guest/nox-agent/build.sh writes it, or null. Any other form has none: builds
 * from before the numbers, and versions someone chose (a date isn't a number).
 */
export function agentBuildNumber(version: string): bigint | null {
  const m = /^([1-9][0-9]*)-src-[0-9a-f]{12}$/.exec(version);
  return m ? BigInt(m[1]) : null;
}

/**
 * What to do in a VM that runs `running` on a host whose copy is `host`: stage
 * the host's copy, drop whatever is staged, or leave things as they are. A
 * build without a number is older than any with one. Two builds nothing orders
 * are left alone, so that a host never stages an older one.
 */
function stagingFor(
  running: { version: string; sha256: string },
  host: HostAgent | null,
): "stage" | "drop" | "leave" {
  if (!host || host.version === null) return "leave";
  if (host.sha256 === running.sha256) return "drop";
  const vm = agentBuildNumber(running.version);
  const own = agentBuildNumber(host.version);
  if (vm !== null && (own === null || own < vm)) return "drop";
  if (own !== null && (vm === null || own > vm)) return "stage";
  return "leave";
}

/**
 * Ask the VM's agent what it runs, and see to the update it applies at its next
 * start: stage the host's copy when that is a newer build, and drop a staged
 * build when the VM already runs the host's build or a newer one (an older host
 * may have staged it). Null when the guest has no agent answering.
 */
export async function agentCheckAndStage(
  socket: string,
  host: HostAgent | null,
  log: Log,
): Promise<AgentState | null> {
  let hello: AgentReply;
  try {
    hello = await agentRequest(socket, { op: "hello" }, 5_000);
  } catch {
    return null;
  }
  if (!hello.ok || !hello.sha256) return null;
  const running = { version: hello.version ?? "", sha256: hello.sha256 };
  let staged = hello.staged || null;
  const todo = stagingFor(running, host);
  if (todo === "stage" && host && host.sha256 !== staged) {
    try {
      const r = await agentRequest(
        socket,
        { op: "stage", size: host.bytes.length, sha256: host.sha256 },
        120_000,
        host.bytes,
      );
      if (r.ok) {
        staged = host.sha256;
        log(
          "Staged nox-agent update {sha} (applies at the guest's next boot)",
          { sha: staged.slice(0, 12) },
        );
      } else {
        log("nox-agent refused the update: {err}", {
          err: r.error ?? "unknown",
        });
      }
    } catch (err) {
      log("Couldn't stage the nox-agent update: {err}", {
        err: String((err as Error).message ?? err),
      });
    }
  }
  // An agent that can't drop it keeps it, and it is still recorded as staged.
  if (todo === "drop" && staged && hello.caps?.includes("unstage")) {
    const sha = staged.slice(0, 12);
    try {
      const r = await agentRequest(socket, { op: "unstage", sha256: staged });
      if (!r.ok) throw new Error(r.error ?? "unknown");
      log(
        "Dropped the staged nox-agent {sha}: the guest runs {version}, which is this host's build or a newer one",
        { sha, version: running.version },
      );
      staged = null;
    } catch (err) {
      log("Couldn't drop the staged nox-agent {sha}: {err}", {
        sha,
        err: String((err as Error).message ?? err),
      });
    }
  }
  return {
    ...running,
    staged: staged && staged !== running.sha256 ? staged : null,
    current: !host || host.sha256 === running.sha256,
  };
}
