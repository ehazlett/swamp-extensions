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
export async function agentRequest(socket: string, req: Record<string, unknown>, timeoutMs = 10_000): Promise<AgentReply> {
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

/** Ask nox-agent to run an action (sync, reboot, poweroff); true when it accepted. */
export async function agentRun(socket: string, cmd: "sync" | "reboot" | "poweroff", timeoutMs?: number): Promise<AgentReply> {
  return await agentRequest(socket, { op: "run", cmd }, timeoutMs);
}
