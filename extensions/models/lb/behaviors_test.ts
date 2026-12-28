import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { behavior as lb } from "./load-balancer.ts";
import { agentExec, agentRequest, FRAME } from "../_lib/host/noxagent.ts";
import {
  fetchGateway,
  gatewayBin,
  gatewayDownload,
  hostArch,
} from "../_lib/host/components.ts";
import { denoRunner, type Runner } from "../_lib/host/exec.ts";
import { hostFiles } from "../vm/_lib/hostfiles_testing.ts";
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
      "too old for metrics; run @ehazlett/lb/lb-apply with refresh",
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

Deno.test("upgrade chains end at the type's version", () => {
  const ups = (lb.upgrades ?? []) as { toVersion: string }[];
  if (ups.length) assertEquals(ups.at(-1)!.toVersion, lb.version, lb.type);
});

// ---- load balancer: rules (its own, the network's owned rule set lb-<name>)

Deno.test("balancer rules: records the LB's own rules from its spec; refused without one; delete forgets them", async () => {
  const { ctx, store } = fakeCtx("loadbalancer-shop", {});
  const run = () => lb.methods.rules.execute({} as never, ctx as never);
  await assertRejects(run, Error, "has no spec");
  await lb.methods.set.execute({ spec: LB_SPEC } as never, ctx as never);
  await run();
  const got = store.get("rules")!.data as {
    owner: string;
    network: string;
    rules: { from: string; to: string; ports: string }[];
  };
  assertEquals([got.owner, got.network], ["lb-shop", "lab"]);
  assertEquals(got.rules.map((r) => `${r.from} ${r.to} ${r.ports}`), [
    "edge vm:lb-shop tcp 80",
    "vm:lb-shop web tcp 8080",
  ]);
  await lb.methods.delete.execute({} as never, ctx as never);
  assertEquals(store.has("rules"), false);
});

Deno.test("balancer set: requireNew refuses an existing spec, unchanged; without it the spec is replaced; made again after delete", async () => {
  const { ctx, store } = fakeCtx("loadbalancer-shop", {});
  const set = (requireNew: boolean, spec: unknown = LB_SPEC) =>
    lb.methods.set.execute({ spec, requireNew } as never, ctx as never);
  await set(true);
  const before = structuredClone(store.get("spec"));
  const changed = { ...LB_SPEC, hostnames: ["other.apps.example.com"] };
  await assertRejects(
    () => set(true, changed),
    Error,
    "load balancer shop already exists: its record. This create asked for a new one",
  );
  assertEquals(store.get("spec"), before);
  await set(false, changed);
  assertEquals(store.get("spec")!.data.hostnames, changed.hostnames);
  await lb.methods.delete.execute({}, ctx);
  await set(true);
});

Deno.test("lb delete: fails when it can't remove the spec, which would keep the name taken", async () => {
  const { ctx, store } = fakeCtx("loadbalancer-shop", {});
  store.set("spec", { spec: "spec", data: LB_SPEC });
  const broken = {
    ...ctx,
    deleteResource: () => Promise.reject(new Error("datastore is read-only")),
  };
  await assertRejects(
    () => lb.methods.delete.execute({}, broken),
    Error,
    "datastore is read-only",
  );
  // Nothing recorded (again, after a delete): nothing to fail on.
  store.clear();
  await lb.methods.delete.execute({}, broken);
});

// ---- apply: nox-gateway fetched, read and sent while other runs replace it

/** A stand-in for nox-gateway: a script that prints its version, as big as asked. */
const gatewayBinary = (version: string, size = 200) =>
  new TextEncoder().encode(
    `#!/bin/sh\necho ${version}\nexit 0\n`.padEnd(size, "#"),
  );
const versionOf = (binary: Uint8Array) =>
  new TextDecoder().decode(binary.subarray(0, 200)).match(/echo (\S+)/)?.[1] ??
    "";

/** Wait until `ok` says so, for 10 s at most. */
async function until(what: string, ok: () => boolean) {
  for (const end = Date.now() + 10_000; !ok();) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * A host with nox's console agent whose nox UI is `serve`, on 127.0.0.1. Its
 * files are in a temporary directory; curl and nox-gateway really run.
 */
async function gatewayHost(serve: () => Response | Promise<Response>) {
  const files = await hostFiles();
  const wanted = `/api/v1/agent/download/gateway/${hostArch()}`;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen() {},
      onError: () => new Response(null, { status: 500 }),
    },
    (req) =>
      new URL(req.url).pathname === wanted
        ? serve()
        : new Response(null, { status: 404 }),
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  await Deno.mkdir("/etc/nox-console-agent", { recursive: true });
  await Deno.writeTextFile(
    "/etc/nox-console-agent/config.json",
    JSON.stringify({ url }),
  );
  const bin = gatewayBin();
  const dir = bin.slice(0, bin.lastIndexOf("/"));
  await Deno.mkdir(dir, { recursive: true });
  /** As every installer does: a new file renamed over the old one. */
  const replace = async (binary: Uint8Array) => {
    await Deno.writeFile(`${bin}.new`, binary, { mode: 0o755 });
    await Deno.rename(`${bin}.new`, bin);
  };
  await replace(gatewayBinary("v1"));
  const tmps: string[] = [];
  const runner: Runner = {
    run(cmd, args, opts) {
      if (cmd === "curl") tmps.push(args[args.indexOf("-o") + 1]);
      return denoRunner.run(files.real(cmd), args.map(files.real), opts);
    },
  };
  return {
    url,
    bin,
    dir,
    replace,
    runner,
    /** Where each download was told to write. */
    tmps,
    /** The files in nox-gateway's directory. */
    left: () => files.list().filter((f) => f.startsWith(`${dir}/`)),
    close: async () => {
      await server.shutdown();
      await files.restore();
    },
  };
}

/** `apply` for the load balancer `name`, whose VM's nox-agent is faked. */
async function applyRun(
  name: string,
  runner: Runner,
  onStatus?: () => Promise<void>,
) {
  const agent = await fakeAgent({ gateway: { versionOf, onStatus } });
  const { ctx, store } = fakeCtx(`loadbalancer-${name}`, {});
  store.set("spec", {
    spec: "spec",
    data: { ...LB_SPEC, name, vm: `lb-${name}` },
  });
  /** The versions it logged that it sends. */
  const sending: unknown[] = [];
  return {
    agent,
    store,
    sending,
    run: (refresh: boolean) =>
      lb.methods.apply.execute(
        { vsockSocket: agent.path, worker: "hv-1", refresh, bootSeconds: 5 },
        {
          ...ctx,
          logger: {
            info(m: string, p?: Record<string, unknown>) {
              if (m.startsWith("Sending nox-gateway")) sending.push(p?.v);
            },
          },
          _runner: runner,
        },
      ),
  };
}

Deno.test("lb apply: two load balancers whose nox-gateway downloads overlap both get the whole binary", async () => {
  const binary = gatewayBinary("v2", 512 << 10);
  const half = binary.length / 2;
  let asked = 0;
  // The second download is caught midway: curl has made its file and has half of it when the
  // first one starts, and gets the rest once the first one has replaced the binary. (Held back
  // whole, it would make its file only after that rename, and nothing would overlap.)
  const host = await gatewayHost(async () => {
    if (++asked === 1) {
      await until(
        "the other download's file",
        () =>
          host.left().some((f) => f !== host.bin && Deno.statSync(f).size > 0),
      );
      return new Response(binary);
    }
    return new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(binary.slice(0, half));
          await until(
            "the first run's binary",
            () => Deno.statSync(host.bin).size === binary.length,
          );
          c.enqueue(binary.slice(half));
          c.close();
        },
      }),
    );
  });
  const a = await applyRun("shop", host.runner);
  const b = await applyRun("blog", host.runner);
  try {
    const done = await Promise.allSettled([a.run(true), b.run(true)]);
    assertEquals(
      done.map((d) => d.status === "rejected" ? String(d.reason) : "ok"),
      ["ok", "ok"],
    );
    assertEquals(asked, 2);
    for (const r of [a, b]) {
      assertEquals(r.agent.binaries, [binary]);
      assertEquals(r.store.get("state")!.data.gatewayVersion, "v2");
    }
    assertEquals(await Deno.readFile(host.bin), binary);
    assertEquals(host.left(), [host.bin]);
  } finally {
    await a.agent.close();
    await b.agent.close();
    await host.close();
  }
});

Deno.test("fetchGateway: a temporary file of its own beside the binary, gone afterwards; a failure keeps the old binary", async () => {
  const old = gatewayBinary("v1");
  const next = gatewayBinary("v2", 64 << 10);
  let answer: () => Response = () => new Response(next);
  const host = await gatewayHost(() => answer());
  const fetch = () => fetchGateway(host.runner, host.url, null);
  const kept = async () => {
    assertEquals(await Deno.readFile(host.bin), old);
    assertEquals(host.left(), [host.bin]);
  };
  const rename = Deno.rename;
  try {
    answer = () => new Response(null, { status: 404 });
    assert((await fetch()).startsWith("nox-gateway not available from"));
    await kept();

    // Half of it, then the connection goes away.
    let partial = false;
    answer = () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(next.slice(0, next.length / 2));
            await until(
              "the partial file",
              () => partial = host.left().length > 1,
            );
            c.error(new Error("cut off"));
          },
        }),
      );
    assert((await fetch()).startsWith("nox-gateway not available from"));
    assert(partial);
    await kept();

    answer = () => new Response(next);
    Deno.rename = () => Promise.reject(new Error("can't be moved"));
    await assertRejects(fetch, Error, "can't be moved");
    Deno.rename = rename;
    await kept();

    assertEquals(await fetch(), `${host.bin} (${hostArch()})`);
    assertEquals(await Deno.readFile(host.bin), next);
    assertEquals((await Deno.stat(host.bin)).mode! & 0o777, 0o755);
    assertEquals(host.left(), [host.bin]);

    assertEquals(host.tmps.length, 4);
    assertEquals(new Set(host.tmps).size, 4);
    for (const t of host.tmps) assert(t.startsWith(`${host.dir}/`), t);
  } finally {
    Deno.rename = rename;
    await host.close();
  }
});

Deno.test("lb apply: a binary replaced while its version is read, or before it is sent, never goes out under another version", async () => {
  const host = await gatewayHost(() => new Response(null, { status: 404 }));
  const v = (n: number) => gatewayBinary(`v${n}`);
  let versions = 0;
  /** Replace the binary just before or just after the first `version` runs. */
  const replacing = (when: "before" | "after"): Runner => ({
    async run(cmd, args, opts) {
      const first = cmd === host.bin && ++versions === 1;
      if (first && when === "before") await host.replace(v(2));
      const r = await host.runner.run(cmd, args, opts);
      if (first && when === "after") await host.replace(v(2));
      return r;
    },
  });
  try {
    for (const when of ["before", "after"] as const) {
      versions = 0;
      await host.replace(v(1));
      const t = await applyRun("shop", replacing(when));
      try {
        await t.run(false);
        assertEquals(versions, 2, when);
        assertEquals(t.sending, ["v2"], when);
        assertEquals(t.agent.binaries, [v(2)], when);
      } finally {
        await t.agent.close();
      }
    }
    // Between reading it and sending: what goes out is still the file whose version was read.
    await host.replace(v(1));
    const t = await applyRun("shop", host.runner, () => host.replace(v(3)));
    try {
      await t.run(false);
      assertEquals(t.sending, ["v1"]);
      assertEquals(t.agent.binaries, [v(1)]);
      assertEquals(await Deno.readFile(host.bin), v(3));
    } finally {
      await t.agent.close();
    }
  } finally {
    await host.close();
  }
});

Deno.test("lb apply: a binary replaced on every try fails after 5, with nothing sent", async () => {
  const host = await gatewayHost(() => new Response(null, { status: 404 }));
  let versions = 0;
  const t = await applyRun("shop", {
    async run(cmd, args, opts) {
      const r = await host.runner.run(cmd, args, opts);
      if (cmd === host.bin) await host.replace(gatewayBinary(`v${++versions}`));
      return r;
    },
  });
  try {
    await assertRejects(() => t.run(false), Error, "keeps being replaced");
    assertEquals(versions, 5);
    assertEquals(t.agent.binaries, []);
    assertEquals(t.store.get("state"), undefined);
  } finally {
    await t.agent.close();
    await host.close();
  }
});

Deno.test("fetchGateway: a download cut off beside another one leaves the other alone", async () => {
  const binary = gatewayBinary("v2", 64 << 10);
  const half = binary.length / 2;
  /** The temporary files that have something in them. */
  const partial = () =>
    host.left().filter((f) => f !== host.bin && Deno.statSync(f).size > 0)
      .length;
  let asked = 0;
  // Both are halfway at the same time; the first is cut off then, and the second gets its
  // rest only once the first one's file is gone.
  const host = await gatewayHost(() => {
    const first = ++asked === 1;
    return new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(binary.slice(0, half));
          await until("both downloads' files", () => partial() === 2);
          if (first) return c.error(new Error("cut off"));
          await until("the other's cleanup", () => partial() === 1);
          c.enqueue(binary.slice(half));
          c.close();
        },
      }),
    );
  });
  try {
    const lines = await Promise.all([
      fetchGateway(host.runner, host.url, null),
      fetchGateway(host.runner, host.url, null),
    ]);
    assertEquals(
      lines.map((l) => l.startsWith("nox-gateway not available from")).sort(),
      [false, true],
      lines.join("\n"),
    );
    assertEquals(await Deno.readFile(host.bin), binary);
    assertEquals(host.left(), [host.bin]);
  } finally {
    await host.close();
  }
});

Deno.test("lb apply: a refresh the nox UI can't serve sends the host's copy", async () => {
  const host = await gatewayHost(() => new Response(null, { status: 404 }));
  const t = await applyRun("shop", host.runner);
  try {
    await t.run(true);
    assertEquals(t.sending, ["v1"]);
    assertEquals(t.agent.binaries, [gatewayBinary("v1")]);
    assertEquals(host.left(), [host.bin]);
  } finally {
    await t.agent.close();
    await host.close();
  }
});

Deno.test("lb apply: nox-gateway replaced after a refresh fetched it never goes out under another version", async () => {
  const host = await gatewayHost(() => new Response(gatewayBinary("v2")));
  const t = await applyRun(
    "shop",
    host.runner,
    () => host.replace(gatewayBinary("v3")),
  );
  try {
    await t.run(true);
    assertEquals(t.sending, ["v2"]);
    assertEquals(t.agent.binaries, [gatewayBinary("v2")]);
    assertEquals(t.store.get("state")!.data.gatewayVersion, "v2");
  } finally {
    await t.agent.close();
    await host.close();
  }
});

Deno.test("lb apply: on a host without nox's console agent, two overlapping release downloads both succeed", async () => {
  const host = await gatewayHost(() => new Response(null, { status: 404 }));
  await Deno.remove("/etc/nox-console-agent/config.json");
  const binary = gatewayBinary("v2", 64 << 10);
  const both = Promise.withResolvers<void>();
  let curls = 0;
  const runner: Runner = {
    async run(cmd, args, opts) {
      if (cmd === "curl") {
        // The pinned release's download; neither returns before both are written.
        await Deno.writeFile(args[args.indexOf("-o") + 1], binary);
        if (++curls === 2) both.resolve();
        await both.promise;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "sha256sum") {
        // The whole new binary carries the pinned checksum, anything else doesn't.
        const got = await Deno.readFile(args[0]);
        const sum = got.length === binary.length ? pinned : "0".repeat(64);
        return { code: 0, stdout: `${sum}  ${args[0]}\n`, stderr: "" };
      }
      return host.runner.run(cmd, args, opts);
    },
  };
  const pinned = gatewayDownload({}, hostArch()).sha256;
  const a = await applyRun("shop", runner);
  const b = await applyRun("blog", runner);
  try {
    const done = await Promise.allSettled([a.run(true), b.run(true)]);
    assertEquals(
      done.map((d) => d.status === "rejected" ? String(d.reason) : "ok"),
      ["ok", "ok"],
    );
    assertEquals(curls, 2);
    for (const r of [a, b]) assertEquals(r.agent.binaries, [binary]);
    assertEquals(await Deno.readFile(host.bin), binary);
    assertEquals(host.left(), [host.bin]);
  } finally {
    await a.agent.close();
    await b.agent.close();
    await host.close();
  }
});

Deno.test(
  "lb apply: closes nox-gateway whether it is sent, already there or can't be read",
  {
    // Fails the test for a file left open.
    sanitizeResources: true,
  },
  async () => {
    const host = await gatewayHost(() => new Response(null, { status: 404 }));
    let broken = false;
    const t = await applyRun("shop", {
      run: (cmd, args, opts) =>
        broken && cmd === host.bin
          ? Promise.reject(new Error("can't run"))
          : host.runner.run(cmd, args, opts),
    });
    try {
      await t.run(false);
      await t.run(false);
      assertEquals(t.sending, ["v1"], "the second run has nothing to send");
      broken = true;
      await assertRejects(() => t.run(false), Error, "can't run");
    } finally {
      await t.agent.close();
      await host.close();
    }
  },
);
