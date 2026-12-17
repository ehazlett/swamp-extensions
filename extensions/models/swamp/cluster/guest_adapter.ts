/**
 * Temporary adapter, to be removed by swamp-extens-40. Serve reaches its
 * member over SSH at a target a provider hands over. This package still
 * drives the simulated Nox guest agent and has no provider that yields SSH
 * targets yet, so it fills serve's transport with that agent's file and exec
 * protocol on IPv4 loopback, under a placeholder target. Nothing here runs
 * against a real machine.
 */
import { request } from "node:http";
import { z } from "npm:zod@4";
import {
  fingerprint,
  type SshTarget,
  sshTarget,
} from "../../provider/contract/contract.ts";
import type { DeliverSecret, Remote, RemoteFile } from "../serve/serve.ts";
import { bytes, check, digest } from "../serve/state.ts";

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

/** Stands where a provider's SSH target will. It reaches nothing over SSH. */
export async function placeholderTarget(
  nox: string,
  vmName: string,
): Promise<SshTarget> {
  const hostKey = "ssh-ed25519 " + new Uint8Array(51).toBase64();
  return sshTarget.parse({
    address: "127.0.0.1",
    port: Number(new URL(nox).port),
    user: "root",
    hostKey,
    hostKeyFingerprint: await fingerprint(hostKey),
    key: { vault: "simulated", key: vmName },
    fleet: "simulated-guest-agent",
    host: vmName,
  });
}

export function guestAgent(
  expected: SshTarget,
  vmName: string,
  machineId: string,
): { remote: Remote; deliverSecret: DeliverSecret } {
  const same = (target: SshTarget) =>
    check(JSON.stringify(target) === JSON.stringify(expected));
  const send = (
    route: string,
    body: Uint8Array,
    method: "POST" | "PUT",
    ms: number,
  ) =>
    exchange(
      expected.port,
      "/api/v1/vms/" + vmName + route,
      body,
      method,
      machineId,
      ms,
    );
  async function put(
    target: SshTarget,
    file: RemoteFile,
    data: Uint8Array,
    ms: number,
  ) {
    same(target);
    const { path, mode, owner } = file;
    const receipt = await send(
      "/files?" + new URLSearchParams({ path, mode, owner }),
      data,
      "PUT",
      ms,
    );
    z.object({
      path: z.literal(path),
      size: z.literal(data.length),
      sha256: z.literal(await digest(data)),
      mode: z.literal(mode),
    }).parse(receipt);
  }
  return {
    remote: {
      verify: (target) => Promise.resolve(same(target)),
      async exec(target, argv, ms) {
        same(target);
        const body = bytes(
          JSON.stringify({ argv, user: "root", timeoutSeconds: 30 }),
        );
        return result.parse(await send("/exec", body, "POST", ms)).stdout;
      },
      copy: put,
    },
    deliverSecret: put,
  };
}
