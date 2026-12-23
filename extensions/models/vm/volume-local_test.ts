import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { kvmPresent } from "../_lib/host/paths.ts";
import { fakeCtx } from "./_lib/context_testing.ts";
import { behavior } from "./volume-local.ts";

Deno.test({
  name:
    "a sparse disk grows, refuses shrinking and can only be forgotten once moved",
  ignore: Deno.build.os !== "linux" || !await kvmPresent(),
  async fn() {
    const dataDir = await Deno.makeTempDir();
    try {
      const { ctx, store } = fakeCtx(
        "web-root",
        behavior.globalArguments.parse({ dataDir, sizeGb: 1 }),
      );
      const { create, resize, forget } = behavior.methods;
      const read = () =>
        behavior.resources.volume.schema.parse(store.get("volume")?.data);
      await create.execute({}, ctx);
      const disk = read();
      assertEquals(disk.sizeBytes, 2 ** 30);
      await resize.execute({ sizeGb: 2 }, ctx);
      assertEquals(read().createdAt, disk.createdAt);
      assertEquals(read().sizeBytes, 2 ** 31);
      await assertRejects(
        () => resize.execute({ sizeGb: 1 }, ctx),
        Error,
        "refusing to shrink",
      );
      await assertRejects(() => forget.execute({}, ctx), Error, "still here");
      assertEquals((await Deno.stat(disk.path)).size, read().sizeBytes);
      await Deno.rename(disk.path, disk.path + ".moved");
      await forget.execute({}, ctx);
      assertEquals(store.size, 0);
    } finally {
      await Deno.remove(dataDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "disk create: a leftover file is refused with requireNew, untouched, and kept without it; a new or deleted one is made",
  ignore: Deno.build.os !== "linux" || !await kvmPresent(),
  async fn() {
    const dataDir = await Deno.makeTempDir();
    try {
      const { ctx, store } = fakeCtx(
        "web-root",
        behavior.globalArguments.parse({ dataDir, sizeGb: 1 }),
      );
      const { create, delete: remove } = behavior.methods;
      const path = `${dataDir}/volumes/web-root.raw`;
      await Deno.mkdir(`${dataDir}/volumes`);
      await Deno.writeTextFile(path, "someone's data");
      await assertRejects(
        () => create.execute({ requireNew: true }, ctx),
        Error,
        `disk web-root already exists: its file ${path}. This create asked for a new one`,
      );
      assertEquals(await Deno.readTextFile(path), "someone's data");
      assertEquals(store.size, 0);
      await create.execute({ requireNew: false }, ctx);
      assertEquals(await Deno.readTextFile(path), "someone's data", "adopted");

      await remove.execute({}, ctx);
      // A record that outlived its file isn't the new disk's history.
      store.set("volume", {
        spec: "volume",
        data: { sourceImage: "/old.raw", createdAt: "2026-01-01T00:00:00Z" },
      });
      await create.execute({ requireNew: true }, ctx);
      const disk = behavior.resources.volume.schema.parse(
        store.get("volume")?.data,
      );
      assertEquals(disk.sizeBytes, 2 ** 30);
      assertEquals(disk.sourceImage, null);
      await assertRejects(
        () => create.execute({ requireNew: true }, ctx),
        Error,
        "already exists",
      );
    } finally {
      await Deno.remove(dataDir, { recursive: true });
    }
  },
});
