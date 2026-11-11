/**
 * Test helpers shared by the notify/* test suites. Not imported by any model,
 * so it is never bundled.
 *
 * @module
 */
import type { Transition } from "./alert.ts";
import type { Fetch } from "./notify.ts";

/** A transition with sensible defaults. */
export const transition = (over: Partial<Transition> = {}): Transition => ({
  kind: "firing",
  key: '["disk-full","@ehazlett/probe/system","web-01",[["path","/"]]]',
  rule: "disk-full",
  probe: "@ehazlett/probe/system",
  target: "web-01",
  labels: { path: "/" },
  severity: "crit",
  value: 0.97,
  threshold: 0.95,
  summary: "system.filesystem.utilization {path=/} on web-01 is 0.97 (>= 0.95)",
  activeSince: "2026-11-11T12:00:00.000Z",
  at: "2026-11-11T12:05:00.000Z",
  notify: ["webhook-ops"],
  ...over,
});

/** A fetch that replays `responses` in order and records each call. */
export function fakeFetch(
  responses: (Response | Error | (() => Promise<Response>))[],
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f: Fetch = (url, init) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) return Promise.reject(r);
    if (typeof r === "function") return r();
    return Promise.resolve(r.clone());
  };
  return { fetch: f, calls };
}
