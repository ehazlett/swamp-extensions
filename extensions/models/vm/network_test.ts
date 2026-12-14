import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior, resolveConfig } from "./network.ts";
import { fakeCtx } from "./_lib/context_testing.ts";

Deno.test("allocate falls back for a busy preferred IP but refuses a busy required IP", async () => {
  const args = behavior.globalArguments.parse({ subnet: "192.0.2.0/29" });
  const { ctx, store } = fakeCtx("lan", args);
  store.set("network", {
    spec: "network",
    data: behavior.resources.network.schema.parse({
      ...resolveConfig("lan", args),
      active: true,
      leases: 0,
      syncedAt: "now",
    }),
  });
  const allocate = behavior.methods.allocate.execute;
  const ip = "192.0.2.3";
  await allocate({ vm: "first", ip }, ctx);
  await assertRejects(
    () => allocate({ vm: "second", ip }, ctx),
    Error,
    "in use",
  );
  assertEquals(store.has("lease-second"), false);
  const mac = "02:00:00:00:00:02";
  await allocate({ vm: "second", preferIp: ip, mac }, ctx);
  const lease = behavior.resources.lease.schema.parse(
    store.get("lease-second")?.data,
  );
  assertEquals(lease.ip, "192.0.2.2");
  assertEquals(lease.mac, mac);
  assertEquals(store.get("lease-first")?.data.ip, ip);
});
