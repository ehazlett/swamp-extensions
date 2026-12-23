import assert from "node:assert/strict";
import { judge, verdict, workerSays } from "./drift.ts";
import type { Finding } from "./finding.ts";
import { goesOn, permanent } from "./repair.ts";
import { Refusal } from "./state.ts";
import { Unavailable } from "../serve/serve.ts";
import { parse } from "jsr:@std/yaml@1.0.10";

const f = (
  kind: Finding["subject"]["kind"],
  name: string,
  cause: Finding["cause"],
  action: Finding["action"],
  providerId: string | null = "m-1",
): Finding => ({
  subject: { kind, name },
  cause,
  lasting: action === "wait" ? "transient" : "permanent",
  action,
  reason: cause,
  providerId,
});
const stopped = f("serve", "serve", "stopped", "restart");
const stale = f("hub", "check-in", "check-in-stale", "wait");
const worker = (cause: Finding["cause"], action: Finding["action"], id = "w") =>
  f("worker", "build-0", cause, action, id);

Deno.test("drift: what a repair may take on", () => {
  const of = (...all: Finding[]) => verdict(all).repair;
  assert.equal(of(), "nothing");
  assert.equal(of(stale), "wait");
  // Its serve is the reason: the repair starts there.
  assert.equal(of(stopped, stale), "available");
  // Not its worker, which cannot be verified while the Hub does not see it.
  assert.equal(of(worker("stopped", "restart"), stale), "wait");
  assert.equal(
    of(f("hub", "check-in", "hub-unreachable", "wait"), stopped),
    "wait",
  );
  assert.equal(
    of(f("serve", "serve", "machine-gone", "restore"), stale),
    "blocked",
  );
  assert.equal(
    of(stopped, worker("reshaped", "scale")),
    "blocked",
  );
  assert.equal(of(worker("extra", "scale")), "nothing");
  // One nothing can be done for stops nothing.
  assert.equal(
    of(
      worker("machine-foreign", "person"),
      f("worker", "build-1", "stopped", "restart"),
    ),
    "available",
  );
  const expired = f("credential", "serve tls-certificate", "expired", "rotate");
  assert.equal(of(expired), "nothing");
  assert.equal(of(expired, stopped), "blocked");
});

Deno.test("drift: no finding but a machine that is gone or taken out replaces one", () => {
  const broken: Parameters<typeof workerSays>[0][] = [
    { tokenState: "expired" },
    { tokenState: "enrolled", serverTokens: 0 },
    { tokenState: "enrolled", serverTokens: 1, bound: false },
    {
      tokenState: "enrolled",
      serverTokens: 1,
      bound: true,
      installed: false,
    },
    {
      tokenState: "enrolled",
      serverTokens: 1,
      bound: true,
      active: "failed",
    },
    {
      tokenState: "enrolled",
      bound: true,
      active: "active",
      status: "absent",
    },
  ];
  for (const h of broken) {
    const [, , action] = workerSays(h)!;
    assert(["restart", "reinstall", "enroll"].includes(action), action);
  }
  assert.equal(
    workerSays({
      tokenState: "enrolled",
      serverTokens: 1,
      bound: true,
      active: "active",
      status: "idle",
      labels: true,
      healthy: true,
    }),
    null,
  );
});

Deno.test("drift: credentials are judged by their dates", () => {
  const now = Date.parse("2030-01-01T00:00:00.000Z");
  const at = (days: number) => new Date(now + days * 86400000).toISOString();
  const { credentials, findings } = judge(
    [
      { of: "serve", kind: "tls-certificate", expiresAt: at(13) },
      { of: "serve", kind: "tls-ca", expiresAt: at(-1) },
      { of: "serve", kind: "join-token", expiresAt: at(0.001) },
      { of: "build-0", kind: "enrollment-token", expiresAt: at(-1) },
      { of: "build-0", kind: "server-token", expiresAt: at(15) },
      { of: "build-1", kind: "server-token", expiresAt: null },
    ],
    14,
    now,
  );
  assert.deepEqual(credentials.map((k) => k.state), [
    "soon",
    "expired",
    "soon",
    "expired",
    "ok",
    "unknown",
  ]);
  assert.deepEqual(findings.map((x) => [x.subject.name, x.cause]), [
    ["serve tls-certificate", "expires-soon"],
    ["serve tls-ca", "expired"],
  ]);
});

Deno.test("repair: the same command goes on only with what was accepted", () => {
  const token = worker("token-ended", "enroll");
  assert(goesOn([token], [token]));
  assert(goesOn([token], []));
  // Less of it is left.
  assert(goesOn([token], [worker("stopped", "restart")]));
  // More of it, another machine, another worker.
  assert(!goesOn([token], [worker("machine-gone", "replace")]));
  assert(!goesOn([token], [worker("token-ended", "enroll", "other")]));
  assert(
    !goesOn([token], [f("worker", "build-1", "stopped", "restart", "w")]),
  );
  // Made again: another machine, and what is still missing on it.
  const gone = worker("machine-gone", "replace");
  assert(goesOn([gone], [worker("token-ended", "enroll", "other")]));
  // The serve was down, so its workers were not known.
  assert(goesOn([stopped], [worker("stopped", "restart")]));
  assert(!goesOn([stopped], [gone]));
});

Deno.test("repair: what may pass is told from what does not", () => {
  assert(!permanent(new Unavailable()));
  assert(!permanent(new Refusal("worker build-0 connect: timeout")));
  assert(!permanent(new Refusal("worker build-0 remove: still-draining")));
  assert(permanent(new Refusal("machine binding changed")));
  assert(permanent(new Refusal("worker build-0: token labels-changed")));
  assert(permanent(new Error("anything unexpected")));
});

Deno.test("no workflow of the package has a schedule; the example has its own", async () => {
  const read = async (path: string) =>
    parse(await Deno.readTextFile(new URL(path, import.meta.url))) as Record<
      string,
      unknown
    >;
  for (const file of Deno.readDirSync(new URL("workflows", import.meta.url))) {
    const w = await read("workflows/" + file.name);
    assert.equal(w.trigger, undefined, file.name);
  }
  const example = await read("examples/inspect-schedule.yaml");
  assert(example.trigger);
  // What it runs is the report, and only that.
  const text = JSON.stringify(example.jobs);
  assert(text.includes("cluster-inspect") && !text.includes("repair"));
});
