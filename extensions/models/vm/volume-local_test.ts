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
