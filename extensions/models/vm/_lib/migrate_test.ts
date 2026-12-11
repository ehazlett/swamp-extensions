import { assertEquals } from "jsr:@std/assert@1.0.19";
import { targetDiskPath } from "./migrate.ts";

Deno.test("targetDiskPath: a disk in the source's volumes dir moves to the target's; others keep their path", () => {
  assertEquals(
    targetDiskPath(
      "/mnt/vmetal/nox/volumes/brickly-root.raw",
      "/mnt/compute/nox/volumes",
    ),
    "/mnt/compute/nox/volumes/brickly-root.raw",
  );
  assertEquals(
    targetDiskPath("/var/lib/nox/volumes/a-root.raw", "/var/lib/nox/volumes/"),
    "/var/lib/nox/volumes/a-root.raw",
  );
  assertEquals(
    targetDiskPath("/srv/disks/data.raw", "/mnt/compute/nox/volumes"),
    "/srv/disks/data.raw",
  );
});
