import { request } from "node:http";
import { z } from "npm:zod@4";
import { type Hub, Unavailable } from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import type { Controller } from "./setup.ts";
import { requireApply } from "./state.ts";

// Simulation transport only. Direct connection, one request, no ambient proxy or redirects.
export const hub: Hub = (origin, body, signal) =>
  new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    if (!port || origin !== "http://127.0.0.1:" + port) {
      return reject(new Error());
    }
    const req = request({
      hostname: "127.0.0.1",
      port,
      method: "POST",
      path: "/federation",
      agent: false,
      signal,
      headers: { "content-type": "application/json" },
    }, (res) => {
      const chunks: Uint8Array[] = [];
      let length = 0;
      res.on("data", (chunk: Uint8Array) => {
        length += chunk.length;
        if (length > 131072) {
          reject(new Error());
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", () => reject(new Unavailable()));
      res.on("end", () => {
        if (res.statusCode === 503 || !res.complete) {
          return reject(new Unavailable());
        }
        if (res.statusCode !== 200) return reject(new Error());
        try {
          const data = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
          resolve(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
          );
        } catch {
          reject(new Error());
        }
      });
    });
    req.on("error", () => reject(new Unavailable()));
    req.end(JSON.stringify(body));
  });

export async function inventory(c: Controller) {
  const read = async (
    op: "federation.member.get" | "federation.token.list",
  ) => {
    const response = await hub(
      c.hub,
      { op, name: c.member },
      AbortSignal.timeout(3000),
    );
    return z.object({ hub: z.literal(c.hubName), data: z.unknown() }).parse(
      response,
    ).data;
  };
  const { now, member } = z.object({
    now: z.iso.datetime(),
    member: z.object({
      name: z.literal(c.member),
      memberId: id,
      role: z.literal("member"),
      removedAt: z.never().optional(),
    }).nullable(),
  }).parse(await read("federation.member.get"));
  requireApply(
    Math.abs(Date.now() - Date.parse(now)) <= 5000,
    "stale Hub inventory",
  );
  const { tokens } = z.object({
    tokens: z.array(
      z.object({
        memberName: z.string(),
        expiresAt: z.iso.datetime().optional(),
      }),
    ),
  }).parse(await read("federation.token.list"));
  return {
    member: member?.memberId ?? null,
    reservations: tokens.filter((t) => t.memberName === c.member),
  };
}
