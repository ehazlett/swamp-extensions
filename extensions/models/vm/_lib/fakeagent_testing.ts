/**
 * A fake nox-agent on a unix socket, for tests: cloud-hypervisor's hybrid
 * vsock handshake, then one request line answered as a script says. Only tests
 * import this (the name keeps it out of `deno test`'s discovery).
 *
 * @module
 */
import { type AgentReply, FRAME } from "../../_lib/host/noxagent.ts";

/** How the fake answers an exec. */
export interface FakeExec {
  /** The reply line (default `{ ok: true }`). */
  reply?: AgentReply;
  /** Raw bytes written after the reply, one write each (the first goes with the reply line). */
  chunks?: Uint8Array[];
  /** After the chunks: close the connection (default), or say nothing more and keep it open. */
  then?: "close" | "silent";
}

export interface FakeScript {
  /** The reply to hello (default: ok with caps gateway and exec). */
  hello?: AgentReply;
  exec?: FakeExec;
}

export interface FakeAgent {
  /** The socket to point the client at. */
  path: string;
  /** Every request line it got, parsed. */
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}

const enc = new TextEncoder();

/** The example from nox's docs/design/load-balancers.md (Metrics history), verbatim. */
export const EXAMPLE_METRICS =
  `{"version":1,"now":"2026-11-15T12:00:41Z","since":"2026-11-14T12:00:41Z",
 "stepSeconds":300,"retentionMinutes":1440,"topN":10,
 "http":[{"route":"web","pool":"web","configured":true,"buckets":[
   {"t":"2026-11-15T11:55:00Z","requests":412,"bytesIn":0,"bytesOut":1843200,
    "status":{"1xx":0,"2xx":400,"3xx":4,"4xx":6,"5xx":2},
    "lb":{"404":0,"502":2,"503":0},"canceled":1,
    "latency":{"sumMs":9120,"maxMs":740,
      "boundsMs":[5,10,25,50,100,250,500,1000,2500,5000,10000],
      "counts":[120,180,60,30,12,6,2,1,0,0,0,0]},
    "clients":{"exact":true,
      "byRequests":[{"address":"203.0.113.7","requests":300,"bytes":1200000}],
      "byBytes":[{"address":"203.0.113.7","requests":300,"bytes":1200000}]}}]}],
 "listeners":[{"name":"pg","protocol":"tcp","pool":"db","configured":true,"buckets":[
   {"t":"2026-11-15T11:55:00Z","connections":3,"failed":0,"bytesIn":52000,
    "bytesOut":880000,"clients":{"exact":true,"byRequests":[],"byBytes":[]}}]}]}
`;

/** One nox-agent frame: [type u8][length u32 big-endian][payload]. */
export function frame(
  type: number,
  payload: Uint8Array | string = new Uint8Array(0),
): Uint8Array {
  const p = typeof payload === "string" ? enc.encode(payload) : payload;
  const b = new Uint8Array(5 + p.length);
  b[0] = type;
  new DataView(b.buffer).setUint32(1, p.length);
  b.set(p, 5);
  return b;
}

/** Frames for an exec that writes `stdout` (in frames of `size` bytes) and exits with `exit`. */
export function execFrames(
  stdout: Uint8Array | string,
  exit: Record<string, unknown>,
  size = 32 << 10,
): Uint8Array[] {
  const out = typeof stdout === "string" ? enc.encode(stdout) : stdout;
  const fs: Uint8Array[] = [];
  for (let off = 0; off < out.length; off += size) {
    fs.push(frame(FRAME.data, out.subarray(off, off + size)));
  }
  fs.push(frame(FRAME.exit, JSON.stringify(exit)));
  return fs;
}

/** Join chunks and cut them again at the given offsets (to split frames across reads). */
export function resplit(chunks: Uint8Array[], cuts: number[]): Uint8Array[] {
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  const out: Uint8Array[] = [];
  let prev = 0;
  for (
    const c of [
      ...cuts.filter((c) => c > 0 && c < all.length).sort((a, b) => a - b),
      all.length,
    ]
  ) {
    out.push(all.subarray(prev, c));
    prev = c;
  }
  return out;
}

async function readLine(
  conn: Deno.Conn,
  pending: { buf: Uint8Array },
): Promise<string | null> {
  const chunk = new Uint8Array(4096);
  for (;;) {
    const nl = pending.buf.indexOf(10);
    if (nl >= 0) {
      const line = new TextDecoder().decode(pending.buf.subarray(0, nl));
      pending.buf = pending.buf.slice(nl + 1);
      return line;
    }
    const n = await conn.read(chunk);
    if (n === null) return null;
    const next = new Uint8Array(pending.buf.length + n);
    next.set(pending.buf);
    next.set(chunk.subarray(0, n), pending.buf.length);
    pending.buf = next;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 2));

/** Start a fake nox-agent; close() it when done. */
export async function fakeAgent(script: FakeScript): Promise<FakeAgent> {
  const dir = await Deno.makeTempDir({ prefix: "fakeagent" });
  const path = `${dir}/vsock.sock`;
  const listener = Deno.listen({ transport: "unix", path });
  const requests: Record<string, unknown>[] = [];
  const conns = new Set<Deno.Conn>();
  const handlers: Promise<void>[] = [];

  const handle = async (conn: Deno.Conn) => {
    const pending = { buf: new Uint8Array(0) };
    try {
      const hs = await readLine(conn, pending);
      if (hs === null || !hs.startsWith("CONNECT ")) return;
      await conn.write(enc.encode("OK 1073741824\n"));
      const line = await readLine(conn, pending);
      if (line === null) return;
      const req = JSON.parse(line) as Record<string, unknown>;
      requests.push(req);
      if (req.op === "hello") {
        await conn.write(
          enc.encode(
            JSON.stringify(
              script.hello ??
                { ok: true, version: "test", caps: ["gateway", "exec"] },
            ) + "\n",
          ),
        );
        return;
      }
      if (req.op !== "exec" || !script.exec) {
        await conn.write(
          enc.encode(
            JSON.stringify({ ok: false, error: `unknown op ${req.op}` }) + "\n",
          ),
        );
        return;
      }
      const ex = script.exec;
      const reply = enc.encode(
        JSON.stringify(
          ex.reply ?? { ok: true, version: "test", user: "root" },
        ) + "\n",
      );
      const chunks = ex.chunks ?? [];
      const first = new Uint8Array(reply.length + (chunks[0]?.length ?? 0));
      first.set(reply);
      if (chunks[0]) first.set(chunks[0], reply.length);
      await conn.write(first);
      for (const c of chunks.slice(1)) {
        await tick();
        for (let off = 0; off < c.length;) {
          off += await conn.write(c.subarray(off));
        }
      }
      if (ex.then === "silent") {
        // Say nothing; wait for the host to give up and close its end.
        const sink = new Uint8Array(1024);
        while ((await conn.read(sink)) !== null) { /* ignore */ }
      }
    } catch {
      // The client went away (or close() closed it).
    } finally {
      conns.delete(conn);
      try {
        conn.close();
      } catch { /* closed */ }
    }
  };

  const loop = (async () => {
    try {
      for await (const conn of listener) {
        conns.add(conn);
        handlers.push(handle(conn));
      }
    } catch { /* listener closed */ }
  })();

  return {
    path,
    requests,
    close: async () => {
      try {
        listener.close();
      } catch { /* closed */ }
      await loop;
      for (const c of conns) {
        try {
          c.close();
        } catch { /* closed */ }
      }
      await Promise.all(handlers);
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
}
