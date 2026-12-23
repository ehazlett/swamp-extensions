import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior } from "./volume-strata.ts";
import { volumeSerial } from "./_lib/volumeprovider.ts";
import type { StrataVolume } from "./_lib/strata.ts";

const GIB = 1024 ** 3;

/** A fake console: volumes in memory, generations and If-Match as the console has them. */
function fakeConsole() {
  const vols = new Map<string, StrataVolume>();
  const atts = new Map<
    string,
    {
      metadata: { id: string; name: string; generation: number };
      spec: Record<string, unknown> & { volume: string; state: string };
      status: {
        phase: string;
        reason?: string;
        device?: { path: string; ublk_id: number };
        refusals?: { code: string; detail: string; guardrail: string }[];
      };
    }
  >();
  const purged: string[] = [];
  const moves: string[] = [];
  const snaps = new Map<
    string,
    {
      id: string;
      name: string;
      state: string;
      created_unix_ms: number;
      generation: number;
    }[]
  >();
  const opState = { value: "succeeded" };
  // How many polls a release stays failed (device_in_use) before the node's retry succeeds.
  const releaseFails = { value: 0 };
  // A refusal the node gives a new attachment (a guardrail), or none.
  const attachRefusal: {
    value: { code: string; detail: string; guardrail: string } | null;
  } = { value: null };
  // The console refuses to set labels; what another run does right after a clone is made.
  const labelsFail = { value: false };
  const afterClone: { value: (() => void) | null } = { value: null };
  let n = 0;
  const calls: string[] = [];
  // A fake of fetch: async to match its signature, though it awaits nothing.
  // deno-lint-ignore require-await
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const m = init.method ?? "GET";
    calls.push(`${m} ${u.pathname}${u.search}`);
    if (new Headers(init.headers).get("authorization") !== "Bearer sck_t_s") {
      return Response.json({ code: "token_invalid" }, { status: 401 });
    }
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const id = u.pathname.split("/")[4];
    const v = id ? vols.get(decodeURIComponent(id)) : undefined;
    const ifMatch = new Headers(init.headers).get("if-match");
    if (u.pathname === "/api/v1/volumes" && m === "GET") {
      const want = (u.searchParams.get("label") ?? "").split(",").filter(
        Boolean,
      ).map((x) => x.split("="));
      const q = u.searchParams.get("q") ?? "";
      const items = [...vols.values()].filter((x) =>
        want.every(([k, val]) => x.labels[k] === val) && x.name.includes(q)
      ).map((x) => ({
        ...x,
        placement: {
          state: x.instance ? "placed" : "unplaced",
          instance: x.instance,
        },
      }));
      return Response.json({
        items,
        total: items.length,
        offset: 0,
        limit: 500,
      });
    }
    // The node, through the console's proxy: one attachment per volume.
    const px = /^\/api\/v1\/instances\/(ins_\w+)\/proxy\/(.*)$/.exec(
      u.pathname,
    );
    if (px) {
      const [, ins, rest] = px;
      if (rest.startsWith("operations/")) {
        return Response.json({ id: rest.split("/")[1], state: opState.value });
      }
      const pm = /^volumes\/(vol_\w+)\/purge$/.exec(rest);
      if (pm && m === "POST") {
        const vol = [...vols.values()].find((x) => x.node_volume === pm[1]);
        if (
          !vol || body.confirm_volume_id !== vol.volume_id ||
          new Headers(init.headers).get("x-strata-console-confirm") !== pm[1]
        ) return Response.json({ code: "invalid_request" }, { status: 400 });
        if (atts.has(vol.name)) {
          return Response.json({ code: "volume_attached" }, { status: 409 });
        }
        purged.push(vol.name);
        return Response.json({ id: "op_1", state: "queued" }, {
          status: 202,
          headers: {
            location: `/api/v1/instances/${ins}/proxy/operations/op_1`,
          },
        });
      }
      const am = /^attachments\/([^/]+)(\/spec)?$/.exec(rest);
      if (am) {
        const key = decodeURIComponent(am[1]);
        const a = [...atts.values()].find((x) =>
          x.metadata.id === key || `name:${x.metadata.name}` === key
        );
        if (!a) return Response.json({ code: "not_found" }, { status: 404 });
        if (m === "GET") {
          if (
            a.spec.state === "released" && a.status.phase === "failed" &&
            --releaseFails.value <= 0
          ) {
            a.status = { phase: "released" };
          }
          return Response.json(a);
        }
        if (ifMatch !== `"${a.metadata.generation}"`) {
          return Response.json({ code: "precondition_failed" }, {
            status: 412,
          });
        }
        if (m === "PUT" && am[2]) {
          a.spec = body;
          a.metadata.generation++;
          a.status.phase = body.state === "released" ? "released" : body.state;
          if (body.state === "released" && releaseFails.value > 0) {
            a.status = {
              phase: "failed",
              reason: "release: stop: device_in_use",
            };
          }
          return Response.json(a);
        }
        if (m === "DELETE") {
          if (a.status.phase !== "released") {
            return Response.json({ code: "attachment_not_released" }, {
              status: 409,
            });
          }
          atts.delete(a.metadata.name);
          return new Response(null, { status: 204 });
        }
      }
      return Response.json({ code: "proxy_route_not_allowed" }, {
        status: 404,
      });
    }
    const mv = /^\/api\/v1\/volumes\/(cvl_\w+)\/move$/.exec(u.pathname);
    if (mv && m === "POST") {
      const vol = vols.get(mv[1])!;
      const a = atts.get(vol.name);
      if (
        a?.status.device && (a.status.device as { in_use?: boolean }).in_use
      ) {
        return Response.json({
          ok: false,
          code: "release_failed",
          detail: "device in use",
          steps: [{ key: "release", state: "failed", detail: "" }],
          volume: vol,
        });
      }
      vols.set(vol.id, {
        ...vol,
        instance: body.instance,
        generation: vol.generation + 1,
      });
      moves.push(body.instance);
      atts.set(vol.name, {
        metadata: {
          id: `att_${vol.id.slice(4)}b`,
          name: body.name,
          generation: 1,
        },
        spec: { volume: vol.node_volume!, state: "running" },
        status: {
          phase: "running",
          device: { path: "/dev/ublkb7", ublk_id: 7 },
        },
      });
      return Response.json({
        ok: true,
        code: null,
        detail: null,
        device: "/dev/ublkb7",
        steps: [],
        volume: vols.get(vol.id),
      });
    }
    const sn =
      /^\/api\/v1\/volumes\/(cvl_\w+)\/snapshots(?:\/([0-9a-f]{32})(\/clone)?)?$/
        .exec(u.pathname);
    if (sn) {
      const vol = vols.get(sn[1])!;
      const list = snaps.get(vol.id) ?? [];
      if (!sn[2] && m === "GET") return Response.json({ items: list });
      if (!sn[2] && m === "POST") {
        if (!vol.instance) {
          return Response.json({ code: "volume_not_placed" }, { status: 409 });
        }
        const s = {
          id: String(list.length + 1).padStart(32, "0"),
          name: body.name,
          state: "live",
          created_unix_ms: 0,
          generation: vol.generation,
        };
        snaps.set(vol.id, [...list, s]);
        return Response.json({ mode: "online", snapshot: s }, { status: 201 });
      }
      if (sn[3] && m === "POST") {
        const nv: StrataVolume = {
          id: `cvl_${++n}`,
          name: body.name,
          generation: 1,
          instance: null,
          labels: {},
          node_volume: null,
          source: vol.source,
          spec: vol.spec,
          volume_id: null,
        };
        // As the console: a body with anything but name and spec is refused, and
        // the clone has no labels, not its source's.
        if (Object.keys(body).some((k) => k !== "name" && k !== "spec")) {
          return Response.json({ code: "invalid_request" }, { status: 400 });
        }
        if ([...vols.values()].some((x) => x.name === body.name)) {
          return Response.json({ code: "volume_name_conflict" }, {
            status: 409,
          });
        }
        vols.set(nv.id, nv);
        afterClone.value?.();
        return Response.json(nv, { status: 201 });
      }
      if (sn[2] && m === "DELETE") {
        snaps.set(
          vol.id,
          list.map((x) => (x.id === sn[2] ? { ...x, state: "deleting" } : x)),
        );
        return Response.json({});
      }
    }
    const lb = /^\/api\/v1\/volumes\/(cvl_\w+)\/labels$/.exec(u.pathname);
    if (lb && m === "PATCH") {
      if (labelsFail.value) {
        return Response.json({ code: "unavailable" }, { status: 503 });
      }
      const vol = vols.get(lb[1])!;
      vols.set(vol.id, {
        ...vol,
        labels: { ...vol.labels, ...body.set },
        generation: vol.generation + 1,
      });
      return Response.json(vols.get(vol.id));
    }
    const att = /^\/api\/v1\/volumes\/(cvl_\w+)\/attach$/.exec(u.pathname);
    if (att && m === "POST") {
      const vol = vols.get(att[1])!;
      if (vol.instance && vol.instance !== body.instance) {
        return Response.json({ code: "volume_placed" }, { status: 409 });
      }
      vols.set(vol.id, {
        ...vol,
        instance: body.instance,
        node_volume: `vol_${vol.id.slice(4)}`,
        volume_id: "ab".repeat(16),
        generation: vol.generation + 1,
      });
      atts.set(vol.name, {
        metadata: {
          id: `att_${vol.id.slice(4)}`,
          name: body.name,
          generation: 1,
        },
        spec: { volume: `vol_${vol.id.slice(4)}`, state: "running" },
        status: attachRefusal.value
          ? { phase: "failed", refusals: [attachRefusal.value] }
          : {
            phase: "running",
            device: { path: "/dev/ublkb1", ublk_id: 1 },
          },
      });
      return Response.json({
        ok: true,
        code: null,
        detail: null,
        steps: [],
        volume: vols.get(vol.id),
      });
    }
    if (u.pathname === "/api/v1/volumes" && m === "POST") {
      if ([...vols.values()].some((x) => x.name === body.name)) {
        return Response.json({ code: "volume_name_conflict" }, { status: 409 });
      }
      const nv: StrataVolume = {
        id: `cvl_${++n}`,
        name: body.name,
        generation: 1,
        instance: null,
        labels: body.labels,
        node_volume: null,
        source: body.source,
        spec: body.spec,
        volume_id: null,
      };
      vols.set(nv.id, nv);
      return Response.json(nv, { status: 201 });
    }
    if (!v) return Response.json({ code: "volume_not_found" }, { status: 404 });
    if (m === "GET") return Response.json({ volume: v, live: null });
    if (ifMatch !== `"${v.generation}"`) {
      return Response.json({ code: "volume_changed" }, { status: 412 });
    }
    if (m === "PUT") {
      if (body.size_bytes < v.spec.size_bytes) {
        return Response.json({ code: "size_shrink" }, { status: 409 });
      }
      const nv = {
        ...v,
        generation: v.generation + 1,
        spec: { ...v.spec, size_bytes: body.size_bytes },
      };
      vols.set(v.id, nv);
      return Response.json(nv);
    }
    if (m === "DELETE") {
      vols.delete(v.id);
      return Response.json({});
    }
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  return {
    vols,
    atts,
    purged,
    moves,
    snaps,
    opState,
    releaseFails,
    attachRefusal,
    labelsFail,
    afterClone,
    calls,
    fetch,
  };
}

function ctxFor(
  f: ReturnType<typeof fakeConsole>,
  args: Record<string, unknown> = {},
) {
  const store = new Map<string, Record<string, unknown>>();
  const globalArgs = behavior.globalArguments.parse({
    volume: "db-data",
    url: "https://strata.test",
    token: "sck_t_s",
    source: "src_1",
    sizeGb: 10,
    ...args,
  });
  return {
    store,
    ctx: {
      globalArgs,
      definition: { name: "vol-db-data" },
      logger: { info() {}, warning() {} },
      writeResource: (
        _spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        store.set(inst, data);
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) => Promise.resolve(store.get(inst) ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      _fetch: f.fetch,
      _pollMs: 1,
      _purgeWaitSeconds: 0,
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
  assertEquals(
    (v.details as Record<string, unknown>).strataName,
    "nox-db-data",
  );
  assertEquals((v.details as Record<string, unknown>).extentKib, 1024);
  assertEquals(f.vols.get("cvl_1")!.labels, {
    "nox/prefix": "nox",
    "nox/volume": "db-data",
  });
  // A rerun after losing its data finds it by its labels instead of making another.
  store.clear();
  await behavior.methods.create.execute({}, ctx);
  assertEquals(f.vols.size, 1);
  assertEquals(store.get("volume")!.providerId, "cvl_1");
});

Deno.test("volume/strata: 1 MiB extents cap a volume at 256 GiB", async () => {
  const f = fakeConsole();
  await assertRejects(
    () => behavior.methods.create.execute({}, ctxFor(f, { sizeGb: 257 }).ctx),
    Error,
    "256 GiB",
  );
  await behavior.methods.create.execute(
    {},
    ctxFor(f, { sizeGb: 257, extentKib: 2048 }).ctx,
  );
  assertEquals(f.vols.size, 1);
});

Deno.test("volume/strata: resize grows with If-Match and never shrinks", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.resize.execute({ sizeGb: 20 }, ctx);
  assertEquals(store.get("volume")!.sizeBytes, 20 * GIB);
  assertEquals(f.vols.get("cvl_1")!.generation, 2);
  await assertRejects(
    () => behavior.methods.resize.execute({ sizeGb: 5 }, ctx),
    Error,
    "never shrink",
  );
  // The same size again changes nothing on the console.
  await behavior.methods.resize.execute({ sizeGb: 20 }, ctx);
  assertEquals(f.vols.get("cvl_1")!.generation, 2);
});

Deno.test("volume/strata: delete removes an unplaced volume; an attached one is refused", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  store.set("volume", { ...store.get("volume")!, vm: "web-1" });
  await assertRejects(
    () => behavior.methods.delete.execute({}, ctx),
    Error,
    "attached to web-1",
  );
  store.set("volume", { ...store.get("volume")!, vm: null });
  await behavior.methods.delete.execute({}, ctx);
  assertEquals(f.vols.size, 0);
  assertEquals(f.purged, [], "an unplaced volume has nothing to purge");
  assert(!store.has("volume"));
  // Deleting again (nothing left) is fine.
  await behavior.methods.delete.execute({}, ctx);
});

Deno.test("volume/strata: attach makes a device on the host, bind and unbind record the VM, delete releases and purges", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await assertRejects(
    () => behavior.methods.bind.execute({ vm: "web-1" }, ctx),
    Error,
    "attach it first",
  );
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  let v = store.get("volume")!;
  assertEquals([v.host, v.device, v.state, v.vm], [
    "hv-1",
    "/dev/ublkb1",
    "available",
    null,
  ]);
  // Again: the same device, no second attachment.
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  assertEquals(f.atts.size, 1);
  await behavior.methods.bind.execute({ vm: "web-1" }, ctx);
  v = store.get("volume")!;
  assertEquals([v.vm, v.state], ["web-1", "attached"]);
  await assertRejects(
    () =>
      behavior.methods.attach.execute({ host: "hv-1", instance: "ins_a" }, ctx),
    Error,
    "detach it first",
  );
  await behavior.methods.unbind.execute({}, ctx);
  assertEquals([store.get("volume")!.vm, store.get("volume")!.state], [
    null,
    "available",
  ]);
  await behavior.methods.delete.execute({}, ctx);
  assertEquals(f.atts.size, 0, "released and deleted");
  assertEquals(f.purged, ["nox-db-data"]);
  assertEquals(f.vols.size, 0);
  assert(!store.has("volume"));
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
  await assertRejects(
    () =>
      behavior.methods.create.execute(
        {},
        ctxFor(f, { token: "sck_t_wrong" }).ctx,
      ),
    Error,
    "401",
  );
});

Deno.test("volume serials: short names as they are, long ones cut with a hash", () => {
  assertEquals(volumeSerial("db"), "nv-db");
  assertEquals(volumeSerial("seventeen-chars-x"), "nv-seventeen-chars-x");
  const a = volumeSerial("a-very-long-volume-name-one"),
    b = volumeSerial("a-very-long-volume-name-two");
  assertEquals(a.length, 20);
  assert(a !== b);
  assert(a.startsWith("nv-a-very-lon"));
});

Deno.test("volume/strata: attaching on another host moves it there", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  await behavior.methods.attach.execute(
    { host: "hv-2", instance: "ins_b" },
    ctx,
  );
  assertEquals(f.moves, ["ins_b"]);
  const v = store.get("volume")!;
  assertEquals([v.host, v.device, v.state], [
    "hv-2",
    "/dev/ublkb7",
    "available",
  ]);
  assertEquals((v.details as Record<string, unknown>).instance, "ins_b");
});

Deno.test("volume/strata: snapshots, a clone adopted by its own volume's create, and a delete that waits on a long purge", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await assertRejects(
    () => behavior.methods.snapshot.execute({ name: "s1" }, ctx),
    Error,
    "never been attached",
  );
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  await behavior.methods.snapshot.execute({ name: "s1" }, ctx);
  const snaps = (store.get("volume")!.details as {
    snapshots: { id: string; name: string }[];
  }).snapshots;
  assertEquals(snaps.map((x) => x.name), ["s1"]);
  // The snapshot list survives other writes.
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  assertEquals(
    (store.get("volume")!.details as { snapshots: unknown[] }).snapshots.length,
    1,
  );
  // Clone: a labelled console volume for the new name, which that volume's create adopts (no size needed).
  await behavior.methods.clone.execute({
    snapshot: snaps[0].id,
    name: "db-copy",
  }, ctx);
  const copy = [...f.vols.values()].find((x) => x.name === "nox-db-copy")!;
  assertEquals(copy.labels, { "nox/prefix": "nox", "nox/volume": "db-copy" });
  const other = ctxFor(f, { volume: "db-copy", sizeGb: null });
  await behavior.methods.create.execute({}, other.ctx);
  assertEquals(other.store.get("volume")!.providerId, copy.id);
  assertEquals(f.vols.size, 2, "adopted, not created again");
  // Delete with a purge still running: deleting, finished by a later sync.
  f.opState.value = "running";
  await behavior.methods.delete.execute(
    {},
    { ...ctx, _pollMs: 1 } as typeof ctx,
  );
  assertEquals(store.get("volume")!.state, "deleting");
  assert(f.vols.has("cvl_1"));
  await behavior.methods.sync.execute({}, ctx);
  assert(f.vols.has("cvl_1"), "still purging");
  f.opState.value = "succeeded";
  await behavior.methods.sync.execute({}, ctx);
  assert(!f.vols.has("cvl_1"));
  assert(!store.has("volume"));
});

Deno.test("volume/strata: delete waits through a failed release the node retries, and gives up with its reason", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  f.releaseFails.value = 3;
  await behavior.methods.delete.execute({}, ctx);
  assertEquals(f.atts.size, 0, "released on the retry and deleted");
  assert(!store.has("volume"));

  const g = fakeConsole();
  const c2 = ctxFor(g);
  await behavior.methods.create.execute({}, c2.ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    c2.ctx,
  );
  g.releaseFails.value = 1e9;
  await assertRejects(
    () =>
      behavior.methods.delete.execute(
        {},
        { ...c2.ctx, _releaseRetrySeconds: 0.05 } as typeof c2.ctx,
      ),
    Error,
    "device_in_use",
  );
  assertEquals(g.atts.size, 1, "the attachment stays for a later retry");
});

Deno.test("volume/strata: an attach the node refuses fails with the refusal's reason", async () => {
  const f = fakeConsole();
  const { ctx } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  f.attachRefusal.value = {
    code: "guardrail_failed",
    guardrail: "journal_on_root_filesystem",
    detail: "/var/lib/strata/journals is on the root filesystem",
  };
  await assertRejects(
    () =>
      behavior.methods.attach.execute(
        { host: "hv-1", instance: "ins_a" },
        ctx,
      ),
    Error,
    "refused: guardrail_failed (journal_on_root_filesystem): /var/lib/strata/journals is on the root filesystem",
  );
});

Deno.test("volume/strata: stop stops the device and forgets it; attach on the same host starts it again", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  await behavior.methods.bind.execute({ vm: "web-1" }, ctx);
  await behavior.methods.stop.execute({ waitSeconds: 5 }, ctx);
  const a = [...f.atts.values()][0];
  assertEquals([a.spec.state, a.status.phase], ["stopped", "stopped"]);
  let v = store.get("volume")!;
  assertEquals([v.host, v.device, v.vm, v.state], [
    "hv-1",
    null,
    "web-1",
    "attached",
  ]);
  // Stopping again changes nothing.
  const gen = a.metadata.generation;
  await behavior.methods.stop.execute({ waitSeconds: 5 }, ctx);
  assertEquals(a.metadata.generation, gen);
  await behavior.methods.attach.execute({
    host: "hv-1",
    instance: "ins_a",
    vm: "web-1",
  }, ctx);
  v = store.get("volume")!;
  assertEquals([a.status.phase, v.device, v.vm, v.state], [
    "running",
    "/dev/ublkb1",
    "web-1",
    "attached",
  ]);
  assertEquals(f.atts.size, 1, "the same attachment");
});

Deno.test("volume/strata: renameVm records the VM's new name (a stopped VM's volume too); again is a no-op", async () => {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({}, ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  await behavior.methods.bind.execute({ vm: "web-1" }, ctx);
  await behavior.methods.stop.execute({ waitSeconds: 5 }, ctx);
  await behavior.methods.renameVm.execute({ from: "web-1", to: "shop-1" }, ctx);
  const v = store.get("volume")!;
  assertEquals([v.vm, v.state, v.host], ["shop-1", "attached", "hv-1"]);
  await behavior.methods.renameVm.execute({ from: "web-1", to: "shop-1" }, ctx);
  await assertRejects(
    () => behavior.methods.renameVm.execute({ from: "db-1", to: "x" }, ctx),
    Error,
    "isn't attached to db-1",
  );
});

Deno.test("volume/strata: the type name and version existing data was written under, and an upgrade chain that ends there", () => {
  assertEquals(behavior.type, "@ehazlett/volume/strata");
  assertEquals(behavior.version, "2026.12.23.1");
  const ups = behavior.upgrades.map((u) => u.toVersion);
  assert(ups.length > 0);
  assertEquals(ups.at(-1), behavior.version);
  assertEquals(
    ups,
    [...ups].sort((x, y) => x.localeCompare(y, undefined, { numeric: true })),
  );
  assert("adopt" in behavior.methods);
});

// ---- requireNew: a create or clone that refuses what exists -----------------

const LABELS = (volume: string) => ({
  "nox/prefix": "nox",
  "nox/volume": volume,
});

/** Puts a volume in the console as another run, or a person, left it. */
function leftover(
  f: ReturnType<typeof fakeConsole>,
  id: string,
  name: string,
  labels: Record<string, string>,
) {
  f.vols.set(id, {
    id,
    name,
    generation: 1,
    instance: null,
    labels,
    node_volume: null,
    source: "src_1",
    spec: { size_bytes: 10 * GIB, extent_kib: 1024, origin: "new" },
    volume_id: null,
  });
}

/** Everything but reads that reached the console. */
const writes = (calls: string[]) => calls.filter((c) => !c.startsWith("GET "));

/** A source volume, attached once, with a snapshot. */
async function withSnapshot() {
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({ requireNew: true }, ctx);
  await behavior.methods.attach.execute(
    { host: "hv-1", instance: "ins_a" },
    ctx,
  );
  await behavior.methods.snapshot.execute({ name: "s1" }, ctx);
  const snapshot = [...f.snaps.values()][0][0].id;
  f.calls.length = 0;
  return { f, ctx, store, snapshot };
}

Deno.test("volume/strata: create with requireNew refuses a labelled volume, an unlabelled one of its name and a record; without it, it adopts as before", async () => {
  for (
    const [labels, name] of [
      [LABELS("db-data"), "renamed-by-hand"],
      [{}, "nox-db-data"],
    ] as const
  ) {
    const f = fakeConsole();
    const { ctx, store } = ctxFor(f);
    leftover(f, "cvl_9", name, labels);
    // Names that only contain it are other volumes.
    leftover(f, "cvl_8", "nox-db-data-2", LABELS("db-data-2"));
    const before = structuredClone([...f.vols]);
    const err = await assertRejects(
      () => behavior.methods.create.execute({ requireNew: true }, ctx),
      Error,
      `volume db-data already exists: Strata volume ${name} (cvl_9). This create asked for a new one`,
    );
    assert(err.message.includes("Nothing that exists was changed"));
    assertEquals([...f.vols], before);
    assertEquals(writes(f.calls), []);
    assertEquals(store.size, 0);
    if ("nox/volume" in labels) {
      await behavior.methods.create.execute({ requireNew: false }, ctx);
      assertEquals(store.get("volume")!.providerId, "cvl_9");
    } else {
      // Never adopted by its name: the console refuses the second one.
      await assertRejects(
        () => behavior.methods.create.execute({}, ctx),
        Error,
        "volume_name_conflict",
      );
      assertEquals(store.size, 0);
    }
    assertEquals([...f.vols], before);
  }
  // A record, readable or not.
  const f = fakeConsole();
  const { ctx, store } = ctxFor(f);
  store.set("volume", { state: "deleting" });
  await assertRejects(
    () => behavior.methods.create.execute({ requireNew: true }, ctx),
    Error,
    "volume db-data already exists: its record",
  );
  assertEquals(f.calls, []);
});

Deno.test("volume/strata: create with requireNew makes a new volume, and again right after its delete", async () => {
  const f = fakeConsole();
  leftover(f, "cvl_8", "nox-db-data-2", LABELS("db-data-2"));
  const { ctx, store } = ctxFor(f);
  await behavior.methods.create.execute({ requireNew: true }, ctx);
  const first = store.get("volume")!.providerId;
  await behavior.methods.delete.execute({}, ctx);
  await behavior.methods.create.execute({ requireNew: true }, ctx);
  assert(store.get("volume")!.providerId !== first);
});

Deno.test("volume/strata: clone with requireNew refuses a labelled `to` (before it cloned nothing and succeeded) and an unlabelled one of its name", async () => {
  for (
    const [labels, name] of [
      [LABELS("db-copy"), "someone-elses"],
      [{}, "nox-db-copy"],
    ] as const
  ) {
    const { f, ctx, store, snapshot } = await withSnapshot();
    leftover(f, "cvl_9", name, labels);
    const before = structuredClone([...f.vols]);
    await assertRejects(
      () =>
        behavior.methods.clone.execute(
          { snapshot, name: "db-copy", requireNew: true },
          ctx,
        ),
      Error,
      `volume db-copy already exists: Strata volume ${name} (cvl_9)`,
    );
    assertEquals([...f.vols], before);
    assertEquals(writes(f.calls), []);
    assertEquals(store.has("clone"), false);
    if ("nox/volume" in labels) {
      await behavior.methods.clone.execute({ snapshot, name: "db-copy" }, ctx);
      assertEquals([...f.vols], before, "as before: nothing cloned");
      assertEquals(store.get("clone")!.providerId, "cvl_9");
    }
  }
});

Deno.test("volume/strata: a clone with requireNew returns its id, and create records that one only", async () => {
  const { f, ctx, store, snapshot } = await withSnapshot();
  await behavior.methods.clone.execute(
    { snapshot, name: "db-copy", requireNew: true },
    ctx,
  );
  const providerId = String(store.get("clone")!.providerId);
  assertEquals(f.vols.get(providerId)!.labels, LABELS("db-copy"));
  const to = ctxFor(f, { volume: "db-copy", sizeGb: null });
  const adopt = () =>
    behavior.methods.create.execute({ requireNew: true, providerId }, to.ctx);

  // Another volume with its labels: refused, nothing recorded.
  leftover(f, "cvl_9", "extra", LABELS("db-copy"));
  await assertRejects(adopt, Error, "Strata volume extra (cvl_9)");
  assertEquals(to.store.size, 0);
  f.vols.delete("cvl_9");
  await adopt();
  assertEquals(to.store.get("volume")!.providerId, providerId);
  await assertRejects(adopt, Error, "its record");

  // An id that isn't this volume's is never recorded, with or without the flag.
  for (const requireNew of [true, false]) {
    const other = ctxFor(f, { volume: "db-other" });
    await assertRejects(
      () =>
        behavior.methods.create.execute({ requireNew, providerId }, other.ctx),
      Error,
      `has no volume ${providerId} labelled for db-other`,
    );
    assertEquals(other.store.size, 0);
  }
});

Deno.test("volume/strata: a clone whose labelling fails names the unlabelled copy, which a new create or clone then refuses", async () => {
  const { f, ctx, store, snapshot } = await withSnapshot();
  const clone = () =>
    behavior.methods.clone.execute(
      { snapshot, name: "db-copy", requireNew: true },
      ctx,
    );
  f.labelsFail.value = true;
  const err = await assertRejects(clone, Error, "labelling it failed");
  const copy = [...f.vols.values()].find((v) => v.name === "nox-db-copy")!;
  assert(err.message.includes(copy.id));
  assertEquals(copy.labels, {}, "a clone doesn't carry its source's labels");
  assertEquals(store.has("clone"), false);
  f.labelsFail.value = false;
  await assertRejects(clone, Error, `Strata volume nox-db-copy (${copy.id})`);
  await assertRejects(
    () =>
      behavior.methods.create.execute(
        { requireNew: true },
        ctxFor(f, { volume: "db-copy" }).ctx,
      ),
    Error,
    `Strata volume nox-db-copy (${copy.id})`,
  );
});

Deno.test("volume/strata: two runs making `to` at once: the clone fails naming both volumes and deletes neither", async () => {
  const { f, ctx, store, snapshot } = await withSnapshot();
  f.afterClone.value = () =>
    leftover(f, "cvl_9", "from-another-run", LABELS("db-copy"));
  const err = await assertRejects(
    () =>
      behavior.methods.clone.execute(
        { snapshot, name: "db-copy", requireNew: true },
        ctx,
      ),
    Error,
    "was made by another run",
  );
  const mine = [...f.vols.values()].find((v) => v.name === "nox-db-copy")!;
  assert(err.message.includes(mine.id) && err.message.includes("cvl_9"));
  assert(f.vols.has("cvl_9") && f.vols.has(mine.id));
  assertEquals(store.has("clone"), false);
});
