import { assertEquals } from "jsr:@std/assert@1.0.19";
import { type LbStateLike, lbStatusChanged } from "./_lib/watch.ts";

const lb = (): LbStateLike => ({
  name: "shop",
  vm: "lb-shop",
  configHash: "H",
  serving: true,
  reloadError: null,
  gatewayVersion: "1.2.0",
  pools: [{
    name: "web",
    backends: [{ address: "10.0.0.5:80", healthy: true }, {
      address: "10.0.0.6:80",
      healthy: true,
    }],
  }],
  listeners: [{ name: "pg", error: null }],
});
// deno-lint-ignore no-explicit-any
const report = (o: Record<string, any> = {}): any => ({
  version: "1.2.0",
  role: "lb",
  config: "H",
  loadedAt: "",
  pools: [{
    name: "web",
    total: 9,
    backends: [
      { address: "10.0.0.5:80", healthy: true, active: 3, total: 90 },
      { address: "10.0.0.6:80", healthy: true, active: 1, total: 70 },
    ],
  }],
  listeners: [{
    name: "pg",
    protocol: "tcp",
    listen: ":5432",
    pool: "pg",
    active: 2,
    total: 5,
    bytesIn: 10,
    bytesOut: 20,
  }],
  ...o,
});

Deno.test("lbStatusChanged: traffic alone isn't a change; health, serving, errors and version are", () => {
  assertEquals(lbStatusChanged(lb(), report()), false);
  const down = report();
  down.pools[0].backends[1].healthy = false;
  assertEquals(lbStatusChanged(lb(), down), true);
  assertEquals(
    lbStatusChanged(lb(), report({ config: "OLD" })),
    true,
    "not serving its config",
  );
  assertEquals(
    lbStatusChanged(lb(), report({ reloadError: "bad route" })),
    true,
  );
  assertEquals(lbStatusChanged(lb(), report({ version: "1.3.0" })), true);
  const lerr = report();
  lerr.listeners[0].error = "address in use";
  assertEquals(lbStatusChanged(lb(), lerr), true);
  assertEquals(
    lbStatusChanged(lb(), null),
    true,
    "no answer: it isn't serving",
  );
});

// ---- @ehazlett/lb/watch check: which LBs on this host are due

import { behavior as watch, dueHere } from "./watch.ts";

function watchCtx(o: {
  worker?: string;
  vms: Record<string, Record<string, unknown>>;
  checked?: Record<string, Record<string, unknown>>;
  // deno-lint-ignore no-explicit-any
  status: Record<string, any>;
  writes?: Record<string, unknown>[];
}) {
  const asked: string[] = [];
  const ctx = {
    globalArgs: { worker: o.worker ?? "h1" },
    definition: { name: `lb-watch-${o.worker ?? "h1"}` },
    logger: { info() {} },
    writeResource: (
      _s: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      o.writes?.push(data);
      return Promise.resolve({ name });
    },
    queryData: (pred: string) =>
      Promise.resolve(
        pred.includes("@ehazlett/lb/balancer")
          ? [{ attributes: lb() }, {
            attributes: { ...lb(), name: "api", vm: "lb-api" },
          }]
          : [],
      ),
    readModelData: (model: string, spec?: string) => {
      if (spec === "vmstatus" && model === `host-${o.worker ?? "h1"}`) {
        return Promise.resolve(
          Object.entries(o.checked ?? {}).map(([n, a]) => ({
            name: `vm-${n}`,
            attributes: a,
          })),
        );
      }
      const a = spec === "vm" ? o.vms[model] : undefined;
      return Promise.resolve(a ? [{ name: "vm", attributes: a }] : []);
    },
    _gatewayStatus: (sock: string) => {
      asked.push(sock);
      return Promise.resolve(o.status[sock] ?? null);
    },
    _now: () => Date.parse("2026-12-12T00:00:00Z"),
  };
  return { ctx, asked };
}

const vmRec = (o: Record<string, unknown> = {}) => ({
  worker: "h1",
  state: "running",
  vsockSocket: "/run/lb-shop.vsock",
  syncedAt: "2026-12-12T00:00:00Z",
  ...o,
});

Deno.test("lb watch: only LBs whose VM runs here are asked; a changed report makes the LB due", async () => {
  const { ctx, asked } = watchCtx({
    vms: {
      "lb-shop": vmRec(),
      "lb-api": vmRec({ worker: "h2", vsockSocket: "/run/lb-api.vsock" }),
    },
    status: { "/run/lb-shop.vsock": report() },
  });
  assertEquals(await dueHere(ctx), []);
  assertEquals(asked, ["/run/lb-shop.vsock"], "lb-api's VM is on h2");
  const down = report();
  down.pools[0].backends[0].healthy = false;
  const w = watchCtx({
    vms: { "lb-shop": vmRec() },
    status: { "/run/lb-shop.vsock": down },
  });
  assertEquals(await dueHere(w.ctx), ["shop"]);
});

Deno.test("lb watch: a VM that isn't running isn't asked; the host's newer check of it wins over the VM's record", async () => {
  const stopped = watchCtx({
    vms: { "lb-shop": vmRec({ state: "stopped" }) },
    status: {},
  });
  assertEquals(await dueHere(stopped.ctx), []);
  assertEquals(stopped.asked, []);
  // The host saw it stop after the VM's record said running.
  const seen = watchCtx({
    vms: { "lb-shop": vmRec() },
    checked: {
      "lb-shop": vmRec({ state: "stopped", syncedAt: "2026-12-12T00:01:00Z" }),
    },
    status: {},
  });
  assertEquals(await dueHere(seen.ctx), []);
  // An older host check doesn't hide a start the VM's record has.
  const started = watchCtx({
    vms: { "lb-shop": vmRec({ syncedAt: "2026-12-12T00:02:00Z" }) },
    checked: {
      "lb-shop": vmRec({ state: "stopped", syncedAt: "2026-12-12T00:01:00Z" }),
    },
    status: {},
  });
  assertEquals(await dueHere(started.ctx), ["shop"], "no answer: not serving");
});

Deno.test("lb watch: check records the due list; the type's upgrades end at its version", async () => {
  const writes: Record<string, unknown>[] = [];
  const { ctx } = watchCtx({
    vms: { "lb-shop": vmRec() },
    status: {},
    writes,
  });
  await watch.methods.check.execute({} as Record<string, never>, ctx);
  assertEquals(writes, [{
    worker: "h1",
    balancers: ["shop"],
    checkedAt: "2026-12-12T00:00:00.000Z",
  }]);
  watch.resources.due.schema.parse(writes[0]);
  assertEquals(watch.type, "@ehazlett/lb/watch");
  assertEquals(watch.upgrades.at(-1)?.toVersion, watch.version);
});
