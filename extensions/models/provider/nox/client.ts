/**
 * The HTTP client of the Nox API: one direct connection per request, the
 * bearer token on every one, and fixed one-line errors.
 */
import { request as plain } from "node:http";
import { request as secure } from "node:https";
import { ProviderError, requireSafe } from "./state.ts";

export interface Reply {
  status: number;
  /** The JSON body. Null for a 429 or 5xx whose body is not JSON. */
  body: unknown;
}

// No environment proxy, redirects, retry agent or cookies, and no host
// supplied by the method caller: the origin is the provider's setting.
function exchange(
  origin: URL,
  token: string,
  path: string,
  timeout: number,
  body?: string,
  method = body === undefined ? "GET" : "POST",
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const tls = origin.protocol === "https:";
    const req = (tls ? secure : plain)({
      hostname: origin.hostname,
      port: origin.port || (tls ? 443 : 80),
      path: "/api/v1" + path,
      agent: false,
      method,
      headers: {
        ...headers,
        accept: "application/json",
        authorization: "Bearer " + token,
        ...body === undefined ? {} : { "content-type": "application/json" },
      },
      ...tls ? { rejectUnauthorized: true } : {},
    }, (res) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          reject(new ProviderError("oversized Nox response"));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        let parsed: unknown = null;
        try {
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
          parsed = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          );
        } catch {
          // A proxy or a restarting server may answer a 5xx without JSON.
          if (status !== 429 && status < 500) {
            return reject(new ProviderError("invalid Nox response"));
          }
        }
        resolve({ status, body: parsed });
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

/** Nox's error code of a reply, or "". */
export function problem(reply: Reply | null) {
  const body = reply?.body;
  return typeof body === "object" && body !== null && "error" in body &&
      typeof body.error === "string"
    ? body.error
    : "";
}

/** A reply that did nothing and may be sent again: Nox asks to retry. */
export function retryable(reply: Reply | null) {
  return reply !== null && (reply.status === 429 || reply.status === 503);
}

/**
 * A credential or permission refusal, as its fixed line, or null. These
 * stop every method, whatever it was doing.
 */
export function refusedCredential(reply: Reply | null) {
  if (reply?.status === 401) return "Nox credential refused";
  if (reply?.status === 403) return "Nox permission refused";
  return null;
}

export class Client {
  private readonly origin: URL;
  private readonly deadline: number;
  constructor(
    baseUrl: string,
    private readonly token: string,
    deadlineMs: number,
  ) {
    this.origin = new URL(baseUrl);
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
  /**
   * A read. 429, 5xx (503 `fleet_unavailable`, `owner_elsewhere`, ...) and
   * lost connections are retried within the deadline. With `absent`, a 404
   * with that code is an answer.
   */
  async get(path: string, absent?: string): Promise<Reply> {
    for (let attempt = 0;; attempt++) {
      try {
        const reply = await exchange(
          this.origin,
          this.token,
          path,
          this.remaining(),
        );
        if (reply.status === 200) return reply;
        if (absent && reply.status === 404 && problem(reply) === absent) {
          return reply;
        }
        const refused = refusedCredential(reply);
        if (refused) throw new ProviderError(refused);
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
  /** One read of a run, held by Nox until it ends or the wait is up. */
  operation(runId: string) {
    const wait = Math.max(
      0,
      Math.min(60, Math.floor(this.remaining() / 1000) - 1),
    );
    return this.get("/runs/" + runId + "?wait=" + wait);
  }
  /**
   * One write. A lost reply is `null`: the caller decides whether the write
   * may be sent again.
   */
  async send(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Reply | null> {
    return await exchange(
      this.origin,
      this.token,
      path,
      this.remaining(),
      body === undefined ? undefined : JSON.stringify(body),
      method,
      headers,
    ).catch((e) => {
      if (e instanceof ProviderError && e.message !== "invalid Nox response") {
        throw e;
      }
      return null;
    });
  }
}
