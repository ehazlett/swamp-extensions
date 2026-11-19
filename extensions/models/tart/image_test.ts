import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { fakeMac, MACOS } from "./_lib/fake_testing.ts";
import {
  type GlobalArgs,
  type ImagesRecord,
  ImagesSchema,
  model,
  pruneCandidates,
  splitRef,
} from "./image.ts";

const MAC = "ghcr.io/cirruslabs/macos-tahoe-base:latest";
const UBU = "ghcr.io/cirruslabs/ubuntu:latest";
const IMAGES = { [MAC]: MACOS, [UBU]: { ...MACOS, os: "linux" as const } };

function ctx(args: Record<string, unknown> = {}) {
  const written: ImagesRecord[] = [];
  return {
    written,
    last: () => written.at(-1)!,
    context: {
      globalArgs: model.globalArguments.parse(args) as GlobalArgs,
      definition: { name: "cache" },
      logger: { info() {}, warning() {} },
      writeResource: (_s: string, n: string, d: Record<string, unknown>) => {
        written.push(ImagesSchema.parse(d));
        return Promise.resolve({ name: n });
      },
    },
  };
}

function run(
  m: keyof typeof model.methods,
  a: Record<string, unknown>,
  mac: ReturnType<typeof fakeMac>,
  c: ReturnType<typeof ctx>,
) {
  return (model.methods[m].execute as (
    a: unknown,
    c: unknown,
  ) => Promise<unknown>)(
    { ...model.methods[m].arguments.parse(a), _host: mac.host },
    c.context,
  );
}

Deno.test("a tag and its digest are one image", async () => {
  const mac = fakeMac({ images: IMAGES, cached: [UBU] });
  const c = ctx();
  await run("sync", {}, mac, c);
  assertEquals(c.last().images.length, 1);
  const i = c.last().images[0];
  assertEquals([i.repository, i.tags, i.names.length, i.sizeGb], [
    "ghcr.io/cirruslabs/ubuntu",
    ["latest"],
    2,
    25,
  ]);
  assert(i.digest?.startsWith("sha256:"));
  assertEquals(c.last().totalGb, 25);
});

Deno.test("pull fetches an image once", async () => {
  const mac = fakeMac({ images: IMAGES, cached: [] });
  const c = ctx();
  await run("pull", { image: MAC }, mac, c);
  assertEquals([c.last().changed, c.last().images.length], [true, 1]);
  await run("pull", { image: MAC }, mac, c);
  assertEquals(c.last().changed, false);
  assertEquals(mac.calls.filter((x) => x.includes("tart pull")).length, 1);
});

Deno.test("delete needs confirm and removes every name of an image", async () => {
  const mac = fakeMac({ images: IMAGES });
  const c = ctx();
  await assertRejects(
    () => run("delete", { image: UBU }, mac, c),
    Error,
    "confirm: true",
  );
  await run("delete", { image: UBU, confirm: true }, mac, c);
  assertEquals(c.last().removed, [UBU]);
  assertEquals(c.last().images.map((i) => i.repository), [
    "ghcr.io/cirruslabs/macos-tahoe-base",
  ]);
  assert(![...mac.cache.keys()].some((n) => n.includes("ubuntu")));
  await run("delete", { image: UBU, confirm: true }, mac, c);
  assertEquals(c.last().changed, false);
});

Deno.test("delete by digest removes the tagged image too", async () => {
  const mac = fakeMac({ images: IMAGES, cached: [UBU] });
  const c = ctx();
  await run("sync", {}, mac, c);
  const digest = c.last().images[0].digest!;
  await run(
    "delete",
    { image: `ghcr.io/cirruslabs/ubuntu@${digest}`, confirm: true },
    mac,
    c,
  );
  assertEquals(c.last().images, []);
});

Deno.test("prune without confirm only says what it would delete", async () => {
  const mac = fakeMac({ images: IMAGES });
  const c = ctx();
  await run("prune", { keep: [MAC] }, mac, c);
  assertEquals([c.last().dryRun, c.last().removed, c.last().images.length], [
    true,
    [UBU],
    2,
  ]);
  await run("prune", { keep: [MAC], confirm: true }, mac, c);
  assertEquals([c.last().dryRun, c.last().removed], [false, [UBU]]);
  assertEquals(c.last().images.map((i) => i.tags[0]), ["latest"]);
  assertEquals(
    c.last().images[0].repository,
    "ghcr.io/cirruslabs/macos-tahoe-base",
  );
});

Deno.test("prune by age keeps images used recently or of unknown age", () => {
  const img = (tag: string, accessed: string | null) => ({
    repository: "r",
    digest: null,
    tags: [tag],
    names: [`r:${tag}`],
    sizeGb: 1,
    accessed,
  });
  const now = new Date("2026-11-19T00:00:00Z");
  const images = [
    img("old", "2026-10-01T00:00:00Z"),
    img("new", "2026-11-18T00:00:00Z"),
    img("unknown", null),
  ];
  assertEquals(
    pruneCandidates(images, [], 30, now).map((i) => i.tags[0]),
    ["old"],
  );
  assertEquals(
    pruneCandidates(images, ["r:old"], 30, now),
    [],
  );
  assertEquals(pruneCandidates(images, [], undefined, now).length, 3);
});

Deno.test("references split into repository, tag, and digest", () => {
  assertEquals(splitRef("ghcr.io/a/b:1.0"), {
    repository: "ghcr.io/a/b",
    tag: "1.0",
    digest: null,
  });
  assertEquals(splitRef("localhost:5000/b"), {
    repository: "localhost:5000/b",
    tag: "latest",
    digest: null,
  });
  assertEquals(splitRef("r/b@sha256:ab").digest, "sha256:ab");
});

Deno.test("image references that could be read as options are refused", () => {
  const a = model.methods.pull.arguments;
  assert(!a.safeParse({ image: "--insecure" }).success);
  assert(!a.safeParse({ image: "a b" }).success);
  assert(a.safeParse({ image: MAC }).success);
});
