import { request } from "node:http";
import { z } from "npm:zod@4";
import { type Binding, bytes, check, digest, type Settings } from "./state.ts";

export type Guard = <T>(
  expected: Readonly<Binding>,
  dispatch: () => Promise<T>,
) => Promise<T>;
export const root = "/var/lib/aster-member";
export const helper = "/usr/local/libexec/aster-guest";
export const maxPiece = 50 * 1024 * 1024;

// The loopback adapter has no ambient proxy, redirect, cookies or write retries.
function exchange(
  port: number,
  path: string,
  body: Uint8Array,
  method: "POST" | "PUT",
  machine: string,
  ms: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      agent: false,
      headers: {
        "content-type": method === "PUT"
          ? "application/octet-stream"
          : "application/json",
        "content-length": body.length,
        "x-aster-machine": machine,
      },
    }, (res) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > 131072) {
          reject(new Error("reply too large"));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          check(
            res.statusCode === 200 &&
              res.headers["x-aster-machine"] === machine && res.complete,
          );
          const data = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
          resolve(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
          );
        } catch {
          reject(new Error("invalid guest response"));
        }
      });
    });
    const timer = setTimeout(() => {
      reject(new Error("guest timeout"));
      req.destroy();
    }, ms);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(body);
  });
}

const result = z.object({
  exitCode: z.literal(0),
  signal: z.null(),
  timedOut: z.literal(false),
  error: z.null(),
  truncated: z.object({ stdout: z.literal(false), stderr: z.literal(false) }),
  stdout: z.string(),
  stderr: z.literal(""),
});
const metadata = z.object({
  regular: z.literal(true),
  links: z.literal(1),
  owner: z.literal("aster"),
  mode: z.literal("0600"),
  parentMode: z.literal("0700"),
  parentOwner: z.literal("aster"),
  scope: z.string(),
});

export class Channel {
  readonly #until: number;
  constructor(
    readonly config: Settings,
    readonly scope: string,
    readonly guard: Guard,
    deadlineMs: number,
  ) {
    check(
      Number.isSafeInteger(deadlineMs) && deadlineMs > 0 &&
        deadlineMs <= 120000,
    );
    this.#until = performance.now() + deadlineMs;
  }
  hasTime(delay = 0) {
    return this.#until - performance.now() > delay;
  }
  remaining() {
    const ms = Math.ceil(this.#until - performance.now());
    check(ms > 0);
    return ms;
  }
  dispatch<T>(action: () => Promise<T>) {
    const expected = Object.freeze({ ...this.config.expected });
    this.remaining();
    return this.guard(expected, () => {
      this.remaining();
      return action();
    });
  }
  private send(route: string, body: Uint8Array, method: "POST" | "PUT") {
    return this.dispatch(() =>
      exchange(
        Number(new URL(this.config.nox).port),
        "/api/v1/vms/" + this.config.vmName + route,
        body,
        method,
        this.config.expected.machineId,
        this.remaining(),
      )
    );
  }
  async exec(...args: string[]): Promise<unknown> {
    const argv = [helper, this.scope, ...args];
    const reply = result.parse(
      await this.send(
        "/exec",
        bytes(JSON.stringify({ argv, user: "root", timeoutSeconds: 30 })),
        "POST",
      ),
    );
    return JSON.parse(reply.stdout);
  }
  async apply(...args: string[]) {
    z.strictObject({ ok: z.literal(true) }).parse(await this.exec(...args));
  }
  async inspectFile(name: string) {
    const meta = metadata.parse(await this.exec("stat", root + "/" + name));
    check(meta.scope === this.scope);
  }
  async put(name: string, data: Uint8Array) {
    check(
      data.length > 0 && data.length <= maxPiece &&
        /^[a-z0-9.-]+$/.test(name) && !name.startsWith("."),
    );
    const path = root + "/" + name;
    const sha256 = await digest(data);
    const receipt = await this.send(
      "/files?" + new URLSearchParams({ path, mode: "0600", owner: "aster" }),
      data,
      "PUT",
    );
    z.object({
      path: z.literal(path),
      size: z.literal(data.length),
      sha256: z.literal(sha256),
      mode: z.literal("0600"),
    }).parse(receipt);
    // A PUT receipt cannot prove ownership or directory permissions.
    await this.inspectFile(name);
  }
}

// The apply owns the claim and exclusion lifetime. Its callback supplies the
// revalidated target and an authoritative final check under that same claim.
interface Claim {
  planDigest: string;
  vmName: string;
  nox: string;
  inspect(): Promise<unknown>;
  current(): Promise<boolean>;
}
export function guestGuard(
  config: Settings,
  underClaim: <T>(fn: (claim: Claim) => Promise<T>) => Promise<T>,
): Guard {
  const { nox, vmName } = config;
  return (expected, dispatch) =>
    underClaim(async (claim) => {
      check(
        claim.nox === nox && claim.vmName === vmName &&
          claim.planDigest === expected.planDigest,
      );
      z.object({
        status: z.literal("owned"),
        simulated: z.literal(true),
        running: z.literal(true),
        agentReady: z.literal(true),
        vmName: z.literal(vmName),
        planDigest: z.literal(expected.planDigest),
        providerBinding: z.literal(expected.providerBinding),
        machineId: z.literal(expected.machineId),
      }).parse(await claim.inspect());
      check(await claim.current() === true);
      return await dispatch();
    });
}
