import { request } from "node:http";
import { ProviderError, requireSafe } from "./state.ts";

interface Reply {
  status: number;
  body: unknown;
  inventory: boolean;
  exclusion: boolean;
  identity: boolean;
}

// One direct connection per request. No environment proxy, redirects, retry
// agent, cookies, bearer credentials or host supplied by the method caller.
function exchange(
  port: number,
  path: string,
  timeout: number,
  body?: string,
  method = body === undefined ? "GET" : "POST",
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: "/api/v1" + path,
      agent: false,
      method,
      headers: body === undefined
        ? headers
        : { ...headers, "content-type": "application/json" },
    }, (res) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          reject(new ProviderError("oversized Nox response"));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
          const status = res.statusCode ?? 0;
          resolve({
            status,
            body: status === 429 || status >= 500 ? null : JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            ),
            inventory: res.headers["x-aster-inventory"] === "complete-fresh",
            exclusion: res.headers["x-aster-exclusion"] === "global",
            identity: res.headers["x-aster-identity"] === "immutable",
          });
        } catch {
          reject(new ProviderError("invalid Nox response"));
        }
      });
    });
    req.on("error", reject);
    const timer = setTimeout(() => {
      reject(new ProviderError("Nox deadline exceeded"));
      req.destroy();
    }, timeout);
    req.on("close", () => clearTimeout(timer));
    req.end(body);
  });
}

export class Client {
  private readonly port: number;
  private readonly deadline: number;
  constructor(baseUrl: string, deadlineMs: number) {
    this.port = Number(new URL(baseUrl).port);
    this.deadline = performance.now() + deadlineMs;
  }
  private remaining() {
    const left = Math.ceil(this.deadline - performance.now());
    requireSafe(left > 0, "Nox deadline exceeded");
    return left;
  }
  async pause(attempt: number) {
    const ms = Math.min(this.remaining(), 10 * 2 ** Math.min(5, attempt));
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  async get(path: string, allowAbsent = false) {
    for (let attempt = 0;; attempt++) {
      try {
        const reply = await exchange(this.port, path, this.remaining());
        if (reply.status === 200) return reply;
        if (
          allowAbsent && reply.status === 404 &&
          isProblem(reply.body, "unknown_vm")
        ) return reply;
        requireSafe(
          reply.status === 429 || reply.status >= 500,
          "Nox read refused",
        );
      } catch (e) {
        if (e instanceof ProviderError) throw e;
      }
      await this.pause(attempt);
    }
  }
  operation(runId: string) {
    const wait = Math.min(60, Math.floor(this.remaining() / 1000));
    return this.get("/runs/" + runId + "?wait=" + wait);
  }
  /**
   * One write, sent once. A lost reply is `null`: the caller reads the state
   * again instead of sending the write a second time.
   */
  send(
    method: "POST" | "DELETE",
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    return exchange(
      this.port,
      path,
      this.remaining(),
      body === undefined ? undefined : JSON.stringify(body),
      method,
      headers,
    ).catch(() => null);
  }
}

export function isProblem(body: unknown, code: string) {
  return typeof body === "object" && body !== null && "error" in body &&
    body.error === code;
}
