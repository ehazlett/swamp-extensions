import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { behavior as lb } from "./load-balancer.ts";
import { agentExec, agentRequest, FRAME } from "../vm/_lib/noxagent.ts";
import {
  EXAMPLE_METRICS,
  execFrames,
  fakeAgent,
  type FakeScript,
  frame,
} from "../vm/_lib/fakeagent_testing.ts";

/** Minimal in-memory context that mimics swamp's data APIs for one behavior. */
function fakeCtx<G>(name: string, globalArgs: G) {
  const store = new Map<
    string,
    { spec: string; data: Record<string, unknown> }
  >();
  return {
    store,
    ctx: {
      globalArgs,
      definition: { name },
      logger: { info() {}, warning() {} },
      writeResource: (
        spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        store.set(inst, { spec, data });
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) =>
        Promise.resolve(store.get(inst)?.data ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      readModelData: (_model: string, spec?: string) =>
        Promise.resolve(
          [...store.entries()].filter(([, v]) => !spec || v.spec === spec).map((
            [n, v],
          ) => ({
            name: n,
            attributes: v.data,
          })),
        ),
    },
  };
}

Deno.test("enrollment: requested, joined, removed, kept as history", async () => {
  const { applyEvent, hostOf } = await import("./enrollment.ts");
  assertEquals(hostOf("enroll-hv-3"), "hv-3");
  let e = applyEvent(null, "hv-3", {
    at: "t1",
    event: "requested",
    by: "alice",
    detail: null,
  }, {
    status: "requested",
    requestedBy: "alice",
    requestedAt: "t1",
    expiresAt: "t2",
  });
  e = applyEvent(e, "hv-3", {
    at: "t3",
    event: "joined",
    by: null,
    detail: null,
  }, {
    status: "joined",
    joinedAt: "t3",
    components: { cloudHypervisor: "v54.0" },
  });
  e = applyEvent(e, "hv-3", {
    at: "t4",
    event: "removed",
    by: "bob",
    detail: null,
  }, { status: "removed", removedBy: "bob", removedAt: "t4" });
  assertEquals([
    e.status,
    e.requestedBy,
    e.joinedAt,
    e.removedBy,
    e.components.cloudHypervisor,
  ], ["removed", "alice", "t3", "bob", "v54.0"]);
  assertEquals(e.history.map((x) => x.event), [
    "requested",
    "joined",
    "removed",
  ]);
});

// ---- load balancer: metrics (through a fake nox-agent) and delete

const LB_SPEC = {
  name: "shop",
  network: "lab",
  vm: "lb-shop",
  hostnames: ["shop.apps.example.com"],
  pools: [{
    name: "web",
    select: "web",
    port: 8080,
    check: {
      path: null,
      intervalSeconds: 5,
      timeoutSeconds: 2,
      rise: 2,
      fall: 3,
    },
  }],
  routes: [{ name: "all", path: "/", pool: "web", hosts: [] }],
  listeners: [],
};
const METRICS_ARGS = {
  step: 5 as const,
  top: 10,
  since: "",
  maxMegabytes: 64,
  worker: "hv-1",
};
const realAgent = { request: agentRequest, exec: agentExec };

/** An LB behavior with a spec, its nox-agent faked by `script`. */
async function lbWithAgent(script: FakeScript, agent = realAgent) {
  const fa = await fakeAgent(script);
  const { ctx, store } = fakeCtx("loadbalancer-shop", {});
  store.set("spec", { spec: "spec", data: LB_SPEC });
  return {
    fa,
    store,
    ctx: { ...ctx, _agent: agent },
    args: { ...METRICS_ARGS, vsockSocket: fa.path },
  };
}

Deno.test("lb metrics: records the gateway's history through nox-agent's exec", async () => {
  const { fa, store, ctx, args } = await lbWithAgent({
    exec: { chunks: execFrames(EXAMPLE_METRICS, { code: 0 }, 300) },
  });
  try {
    const out = await lb.methods.metrics.execute(args, ctx);
    assertEquals(out.dataHandles, [{ name: "metrics" }]);
    const rec = store.get("metrics")!;
    assertEquals(rec.spec, "metrics");
    const m = lb.resources.metrics.schema.parse(rec.data);
    assertEquals([m.name, m.network, m.vm, m.worker], [
      "shop",
      "lab",
      "lb-shop",
      "hv-1",
    ]);
    assertEquals(m.format, 1);
    assert(
      !("version" in rec.data),
      "the document's version is stored as format",
    );
    assertEquals(m.query, { since: null, step: 5, top: 10 });
    assertEquals(m.stepSeconds, 300);
    assertEquals(m.since, "2026-11-14T12:00:41Z");
    assertEquals(m.http[0].route, "web");
    assertEquals(m.http[0].buckets[0].status["5xx"], 2);
    assertEquals(
      m.http[0].buckets[0].clients.byRequests[0].address,
      "203.0.113.7",
    );
    assertEquals(m.listeners[0].buckets[0].connections, 3);
    assert(!Number.isNaN(Date.parse(m.readAt)));
    // hello (its caps checked), then the gateway's metrics command.
    assertEquals(fa.requests.map((r) => r.op), ["hello", "exec"]);
    assertEquals(fa.requests[1].argv, [
      "/usr/local/bin/nox-gateway",
      "metrics",
      "--step",
      "5",
      "--top",
      "10",
    ]);
    assertEquals(fa.requests[1].timeout, 90);
  } finally {
    await fa.close();
  }
});

Deno.test("lb metrics: since, step and top reach the command", async () => {
  const { fa, ctx, args } = await lbWithAgent({
    exec: { chunks: execFrames(EXAMPLE_METRICS, { code: 0 }) },
  });
  try {
    await lb.methods.metrics.execute({
      ...args,
      step: 60,
      top: 3,
      since: "2026-11-15T06:00:00Z",
    }, ctx);
    assertEquals(fa.requests[1].argv, [
      "/usr/local/bin/nox-gateway",
      "metrics",
      "--step",
      "60",
      "--top",
      "3",
      "--since",
      "2026-11-15T06:00:00Z",
    ]);
  } finally {
    await fa.close();
  }
  assertThrows(() =>
    lb.methods.metrics.arguments.parse({
      ...METRICS_ARGS,
      vsockSocket: "/x",
      step: 2,
    })
  );
  assertThrows(() =>
    lb.methods.metrics.arguments.parse({
      ...METRICS_ARGS,
      vsockSocket: "/x",
      since: "yesterday",
    })
  );
  assertEquals(
    lb.methods.metrics.arguments.parse({ vsockSocket: "/x", worker: "hv-1" })
      .step,
    5,
  );
});

Deno.test("lb metrics: an agent without exec is refused before anything runs", async () => {
  const { fa, store, ctx, args } = await lbWithAgent({
    hello: { ok: true, version: "2026.10.1", caps: ["gateway"] },
    exec: { chunks: execFrames(EXAMPLE_METRICS, { code: 0 }) },
  });
  try {
    await assertRejects(
      () => lb.methods.metrics.execute(args, ctx),
      Error,
      "nox-agent 2026.10.1 in lb-shop can't run commands (no exec)",
    );
    assertEquals(fa.requests.map((r) => r.op), ["hello"]);
    assert(!store.has("metrics"));
  } finally {
    await fa.close();
  }
});

Deno.test("lb metrics: a failed command writes nothing and says why", async () => {
  const { fa, store, ctx, args } = await lbWithAgent({
    exec: {
      chunks: [
        frame(
          FRAME.stderr,
          "usage: nox-gateway run|check|status|version [flags]\n",
        ),
        frame(FRAME.exit, JSON.stringify({ code: 2 })),
      ],
    },
  });
  try {
    await assertRejects(
      () => lb.methods.metrics.execute(args, ctx),
      Error,
      "too old for metrics; run @ehazlett/nox/lb-apply with refresh",
    );
    assert(!store.has("metrics"));
  } finally {
    await fa.close();
  }
  const bad = await lbWithAgent({
    exec: { chunks: execFrames("<html>", { code: 0 }) },
  });
  try {
    await assertRejects(
      () => lb.methods.metrics.execute(bad.args, bad.ctx),
      Error,
      "aren't JSON",
    );
    assert(!bad.store.has("metrics"));
  } finally {
    await bad.fa.close();
  }
});

Deno.test("lb metrics: a silent agent runs into the deadline and keeps the last record", async () => {
  const shortDeadline = {
    request: agentRequest,
    exec:
      ((s, argv, o) =>
        agentExec(s, argv, { ...o, deadlineMs: 200 })) as typeof agentExec,
  };
  const { fa, store, ctx, args } = await lbWithAgent({
    exec: { chunks: [frame(FRAME.data, "{")], then: "silent" },
  }, shortDeadline);
  const last = { name: "shop", readAt: "2026-11-15T10:00:00Z" };
  store.set("metrics", { spec: "metrics", data: last });
  try {
    await assertRejects(
      () => lb.methods.metrics.execute(args, ctx),
      Error,
      "didn't finish nox-gateway metrics",
    );
    assertEquals(store.get("metrics")!.data, last);
  } finally {
    await fa.close();
  }
});

Deno.test("lb metrics: an agent that isn't there, or a missing spec, fails clearly", async () => {
  const { fa, store, ctx, args } = await lbWithAgent({});
  await fa.close(); // nothing listens on the socket now
  await assertRejects(
    () => lb.methods.metrics.execute(args, ctx),
    Error,
    "nox-agent in lb-shop isn't answering",
  );
  store.delete("spec");
  let called = false;
  const spy = {
    request:
      (() => (called = true,
        Promise.reject(new Error("no")))) as unknown as typeof agentRequest,
    exec: agentExec,
  };
  await assertRejects(
    () => lb.methods.metrics.execute(args, { ...ctx, _agent: spy }),
    Error,
    "has no spec",
  );
  assert(!called, "the agent isn't contacted without a spec");
});

Deno.test("lb delete: forgets spec, state and metrics, and LBs that never read metrics", async () => {
  const { ctx, store } = fakeCtx("loadbalancer-shop", {});
  store.set("spec", { spec: "spec", data: LB_SPEC });
  store.set("state", { spec: "state", data: { name: "shop" } });
  store.set("metrics", { spec: "metrics", data: { name: "shop" } });
  await lb.methods.delete.execute({}, ctx);
  assertEquals(store.size, 0);
  store.set("spec", { spec: "spec", data: LB_SPEC });
  store.set("state", { spec: "state", data: { name: "shop" } });
  // A real store throws for a resource that was never written; delete carries on.
  const strict = {
    ...ctx,
    deleteResource: (n: string) =>
      store.has(n)
        ? ctx.deleteResource(n)
        : Promise.reject(new Error(`no ${n}`)),
  };
  await lb.methods.delete.execute({}, strict);
  assertEquals(store.size, 0);
});

Deno.test("upgrade chains end at each type's version", async () => {
  for (const m of ["./load-balancer.ts", "./enrollment.ts"]) {
    const { behavior: b } = await import(m);
    const ups = (b.upgrades ?? []) as { toVersion: string }[];
    if (!ups.length) continue;
    assertEquals(ups.at(-1)!.toVersion, b.version, b.type);
  }
});
