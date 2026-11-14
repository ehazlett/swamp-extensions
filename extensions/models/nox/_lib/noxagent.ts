/**
 * Talk to nox-agent in a guest over the VM's hybrid vsock socket (on this
 * host): cloud-hypervisor's "CONNECT <port>" handshake, then nox-agent's one
 * JSON request line → one JSON reply line.
 *
 * @module
 */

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
  /** hello: what the agent can do (newer agents): "trim", "setip". */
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
async function readLine(conn: Deno.Conn, max = 16384): Promise<{ line: string; rest: Uint8Array }> {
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
    if (nl >= 0) return { line: new TextDecoder().decode(buf.subarray(0, nl)), rest: buf.slice(nl + 1) };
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
    if (!hs.line.startsWith("OK ")) throw new Error(`vsock handshake: ${hs.line}`);
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    if (body) {
      for (let off = 0; off < body.length;) off += await conn.write(body.subarray(off));
    }
    const r = await readLine(conn);
    return JSON.parse(r.line) as AgentReply;
  } catch (err) {
    if (err instanceof Deno.errors.BadResource || err instanceof Deno.errors.Interrupted) {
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
export async function agentGetFile(socket: string, path: string, maxSize = 65536, timeoutMs = 5_000): Promise<string | null> {
  const conn = await Deno.connect({ transport: "unix", path: socket });
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  try {
    await conn.write(new TextEncoder().encode(`CONNECT ${AGENT_VSOCK_PORT}\n`));
    const hs = await readLine(conn);
    if (!hs.line.startsWith("OK ")) throw new Error(`vsock handshake: ${hs.line}`);
    await conn.write(new TextEncoder().encode(JSON.stringify({ op: "get", path, maxSize }) + "\n"));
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
    if (err instanceof Deno.errors.BadResource || err instanceof Deno.errors.Interrupted) throw new Error("nox-agent did not answer in time");
    throw err;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

/** Write a file in the guest atomically through nox-agent's put (its directory must exist). */
export async function agentPutFile(socket: string, path: string, content: string, opts: { mode: number; owner?: string }, timeoutMs = 10_000): Promise<void> {
  const body = new TextEncoder().encode(content);
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), (b) => b.toString(16).padStart(2, "0")).join("");
  const r = await agentRequest(socket, { op: "put", path, size: body.length, sha256: sha, mode: opts.mode, ...(opts.owner ? { owner: opts.owner } : {}) }, timeoutMs, body);
  if (!r.ok) throw new Error(`put ${path}: ${r.error ?? "failed"}`);
}

/** A guest user's home, from the guest's /etc/passwd through nox-agent (null: no such user). */
export async function agentHomeOf(socket: string, user: string): Promise<string | null> {
  if (user === "root") return "/root";
  const passwd = (await agentGetFile(socket, "/etc/passwd", 1 << 20)) ?? "";
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f[0] === user && f[5]) return f[5];
  }
  return null;
}

/** Ask nox-agent to run an action (sync, reboot, poweroff, trim); true when it accepted. */
export async function agentRun(socket: string, cmd: "sync" | "reboot" | "poweroff" | "trim", timeoutMs?: number): Promise<AgentReply> {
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

/**
 * Ask the VM's agent what it runs and, when that isn't the host's build (and
 * isn't already staged), stage the host's build for its next start. Null when
 * the guest has no agent answering.
 */
export async function agentCheckAndStage(
  socket: string,
  hostBinary: string | null,
  log: (msg: string, props: Record<string, unknown>) => void,
): Promise<AgentState | null> {
  let hello: AgentReply;
  try {
    hello = await agentRequest(socket, { op: "hello" }, 5_000);
  } catch {
    return null;
  }
  if (!hello.ok || !hello.sha256) return null;
  let staged = hello.staged || null;
  let want: string | null = null;
  let bin: Uint8Array<ArrayBuffer> | null = null;
  if (hostBinary) {
    try {
      bin = await Deno.readFile(hostBinary);
      want = await sha256Hex(bin);
    } catch { /* no host copy */ }
  }
  if (bin && want && want !== hello.sha256 && want !== staged) {
    try {
      const r = await agentRequest(socket, { op: "stage", size: bin.length, sha256: want }, 120_000, bin);
      if (r.ok) {
        staged = want;
        log("Staged nox-agent update {sha} (applies at the guest's next boot)", { sha: want.slice(0, 12) });
      } else {
        log("nox-agent refused the update: {err}", { err: r.error ?? "unknown" });
      }
    } catch (err) {
      log("Couldn't stage the nox-agent update: {err}", { err: String((err as Error).message ?? err) });
    }
  }
  return {
    version: hello.version ?? "",
    sha256: hello.sha256,
    staged: staged && staged !== hello.sha256 ? staged : null,
    current: !want || want === hello.sha256,
  };
}
