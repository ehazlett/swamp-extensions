import assert from "node:assert/strict";
import { model } from "./size_class.ts";
import { recorder } from "./own_types_fixture.ts";

Deno.test("size-class records its settings", async () => {
  const settings = { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 };
  const { context, written } = recorder(settings);
  await model.methods.record.execute({}, context);
  assert.deepEqual(written, [
    { spec: "sizeClass", name: "sizeClass", data: settings },
  ]);
});

Deno.test("size-class refuses a bad class and writes nothing", async () => {
  for (
    const bad of [
      { name: "Small", cpus: 2, memoryMb: 1, diskGb: 1 },
      { name: "s", cpus: 0, memoryMb: 1, diskGb: 1 },
      { name: "s", cpus: 1, memoryMb: 1, diskGb: 1, extra: true },
    ]
  ) {
    const { context, written } = recorder(bad);
    await assert.rejects(model.methods.record.execute({}, context));
    assert.deepEqual(written, []);
  }
});
