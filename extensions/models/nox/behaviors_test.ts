import { assertEquals } from "jsr:@std/assert@1.0.19";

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

Deno.test("upgrade chains end at the type's version", async () => {
  const { behavior: b } = await import("./enrollment.ts");
  const ups = (b.upgrades ?? []) as { toVersion: string }[];
  if (ups.length) assertEquals(ups.at(-1)!.toVersion, b.version, b.type);
});
