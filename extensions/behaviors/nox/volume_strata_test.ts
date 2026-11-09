import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior } from "./volume-strata.ts";
import { volumeSerial } from "./_lib/volumeprovider.ts";
import type { StrataVolume } from "./_lib/strata.ts";

const GIB = 1024 ** 3;

/** A fake console: volumes in memory, generations and If-Match as the console has them. */
function fakeConsole() {
  const vols = new Map<string, StrataVolume>();
  let n = 0;
  const calls: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const m = init.method ?? "GET";
    calls.push(`${m} ${u.pathname}${u.search}`);
    if (new Headers(init.headers).get("authorization") !== "Bearer sck_t_s") return Response.json({ code: "token_invalid" }, { status: 401 });
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const id = u.pathname.split("/")[4];
    const v = id ? vols.get(decodeURIComponent(id)) : undefined;
    const ifMatch = new Headers(init.headers).get("if-match");
    if (u.pathname === "/api/v1/volumes" && m === "GET") {
      const want = (u.searchParams.get("label") ?? "").split(",").filter(Boolean).map((x) => x.split("="));
      const items = [...vols.values()].filter((x) => want.every(([k, val]) => x.labels[k] === val)).map((x) => ({ ...x, placement: { state: x.instance ? "placed" : "unplaced", instance: x.instance } }));
      return Response.json({ items, total: items.length, offset: 0, limit: 500 });
    }
    if (u.pathname === "/api/v1/volumes" && m === "POST") {
      if ([...vols.values()].some((x) => x.name === body.name)) return Response.json({ code: "volume_name_conflict" }, { status: 409 });
      const nv: StrataVolume = { id: `cvl_${++n}`, name: body.name, generation: 1, instance: null, labels: body.labels, node_volume: null, source: body.source, spec: body.spec, volume_id: null };
      vols.set(nv.id, nv);
      return Response.json(nv, { status: 201 });
    }
    if (!v) return Response.json({ code: "volume_not_found" }, { status: 404 });
    if (m === "GET") return Response.json({ volume: v, live: null });
    if (ifMatch !== `"${v.generation}"`) return Response.json({ code: "volume_changed" }, { status: 412 });
    if (m === "PUT") {
      if (body.size_bytes < v.spec.size_bytes) return Response.json({ code: "size_shrink" }, { status: 409 });
      const nv = { ...v, generation: v.generation + 1, spec: { ...v.spec, size_bytes: body.size_bytes } };
      vols.set(v.id, nv);
      return Response.json(nv);
    }
    if (m === "DELETE") {
      vols.delete(v.id);
      return Response.json({});
    }
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  return { vols, calls, fetch };
}

function ctxFor(f: ReturnType<typeof fakeConsole>, args: Record<string, unknown> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const globalArgs = behavior.globalArguments.parse({ volume: "db-data", url: "https://strata.test", token: "sck_t_s", source: "src_1", sizeGb: 10, ...args });
  return {
    store,
    ctx: {
      globalArgs,
      definition: { name: "vol-db-data" },
      logger: { info() {}, warning() {} },
      writeResource: (_spec: string, inst: string, data: Record<string, unknown>) => {
        store.set(inst, data);
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) => Promise.resolve(store.get(inst) ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      _fetch: f.fetch,
    },
  };
}

Deno.test("volume/strata: create makes one labelled console volume, and adopts it on a second run", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  const v = store.get("volume")!;
  assertEquals(v.provider, "strata");
  assertEquals(v.providerId, "cvl_1");
  assertEquals(v.sizeBytes, 10 * GIB);
  assertEquals(v.state, "available");
  assertEquals(v.serial, "nv-db-data");
  assertEquals((v.details as Record<string, unknown>).strataName, "nox-db-data");
  assertEquals((v.details as Record<string, unknown>).extentKib, 1024);
  assertEquals(f.vols.get("cvl_1")!.labels, { "nox/prefix": "nox", "nox/volume": "db-data" });
  // A rerun after losing its data finds it by its labels instead of making another.
  store.clear();
  await behavior.methods.create.execute({}, ctx);
  assertEquals(f.vols.size, 1);
  assertEquals(store.get("volume")!.providerId, "cvl_1");
});

Deno.test("volume/strata: 1 MiB extents cap a volume at 256 GiB", async () => {
  const f = fakeConsole();
  await assertRejects(() => behavior.methods.create.execute({}, ctxFor(f, { sizeGb: 257 }).ctx), Error, "256 GiB");
  await behavior.methods.create.execute({}, ctxFor(f, { sizeGb: 257, extentKib: 2048 }).ctx);
  assertEquals(f.vols.size, 1);
});

Deno.test("volume/strata: resize grows with If-Match and never shrinks", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.resize.execute({ sizeGb: 20 }, ctx);
  assertEquals(store.get("volume")!.sizeBytes, 20 * GIB);
  assertEquals(f.vols.get("cvl_1")!.generation, 2);
  await assertRejects(() => behavior.methods.resize.execute({ sizeGb: 5 }, ctx), Error, "never shrink");
  // The same size again changes nothing on the console.
  await behavior.methods.resize.execute({ sizeGb: 20 }, ctx);
  assertEquals(f.vols.get("cvl_1")!.generation, 2);
});

Deno.test("volume/strata: delete removes an unplaced volume; a placed one or an attached one is refused", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  f.vols.set("cvl_1", { ...f.vols.get("cvl_1")!, instance: "ins_a" });
  await assertRejects(() => behavior.methods.delete.execute({}, ctx), Error, "placed on");
  f.vols.set("cvl_1", { ...f.vols.get("cvl_1")!, instance: null });
  store.set("volume", { ...store.get("volume")!, vm: "web-1" });
  await assertRejects(() => behavior.methods.delete.execute({}, ctx), Error, "attached to web-1");
  store.set("volume", { ...store.get("volume")!, vm: null });
  await behavior.methods.delete.execute({}, ctx);
  assertEquals(f.vols.size, 0);
  assert(!store.has("volume"));
  // Deleting again (nothing left) is fine.
  await behavior.methods.delete.execute({}, ctx);
});

Deno.test("volume/strata: sync marks a volume the console lost", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  f.vols.clear();
  await behavior.methods.sync.execute({}, ctx);
  assertEquals(store.get("volume")!.state, "error");
  assert(String(store.get("volume")!.lastError).includes("no volume"));
});

Deno.test("volume/strata: a refused token is an error, not an empty answer", async () => {
  const f = fakeConsole();
  await assertRejects(() => behavior.methods.create.execute({}, ctxFor(f, { token: "sck_t_wrong" }).ctx), Error, "401");
});

Deno.test("volume serials: short names as they are, long ones cut with a hash", () => {
  assertEquals(volumeSerial("db"), "nv-db");
  assertEquals(volumeSerial("seventeen-chars-x"), "nv-seventeen-chars-x");
  const a = volumeSerial("a-very-long-volume-name-one"), b = volumeSerial("a-very-long-volume-name-two");
  assertEquals(a.length, 20);
  assert(a !== b);
  assert(a.startsWith("nv-a-very-lon"));
});
