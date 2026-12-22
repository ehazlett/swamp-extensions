// What the unit tests of aster-revisions share: an in-memory datastore with
// the method context over it, two size classes and two providers' catalogs.
import type { Context } from "./revisions.ts";

type Row = {
  behavior: string;
  spec: string;
  name: string;
  version: number;
  createdAt: string;
  attributes: Record<string, unknown>;
};

/** An in-memory datastore with the method context over it. */
export class Store {
  rows: Row[] = [];
  #clock = 0;
  put(behavior: string, spec: string, name: string, attributes: unknown) {
    const version =
      this.rows.filter((r) => r.behavior === behavior && r.name === name)
        .length + 1;
    this.rows.push({
      behavior,
      spec,
      name,
      version,
      createdAt: new Date(Date.UTC(2026, 11, 21) + ++this.#clock * 1000)
        .toISOString(),
      attributes: structuredClone(attributes) as Record<string, unknown>,
    });
    return { name };
  }
  context(name = "aster-revisions"): Context {
    return {
      definition: { name },
      writeResource: (spec, n, data) =>
        Promise.resolve(this.put(name, spec, n, data)),
      readModelData: (behavior, spec) =>
        Promise.resolve(
          this.rows.filter((r) =>
            r.behavior === behavior && (!spec || r.spec === spec)
          ),
        ),
    };
  }
  of(behavior: string, spec?: string) {
    return this.rows.filter((r) =>
      r.behavior === behavior && (!spec || r.spec === spec)
    );
  }
  latest(behavior: string, name: string) {
    return this.rows.filter((r) => r.behavior === behavior && r.name === name)
      .at(-1)?.attributes;
  }
}

export const LAB = { cpus: 4, memoryMb: 8192, diskGb: 64 };
/** A bench: Aster size classes, and two providers' catalogs. */
export function bench() {
  const store = new Store();
  for (
    const c of [
      { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
      { name: "large", cpus: 8, memoryMb: 16384, diskGb: 160 },
    ]
  ) {
    store.put("aster-size-" + c.name, "sizeClass", "sizeClass", c);
  }
  // A provider that makes machines: limits only.
  store.put("lab-vms", "capabilities", "capabilities", {
    images: ["debian-13"],
    sizeClasses: [],
    limits: LAB,
    networks: ["lab"],
    features: ["stop"],
  });
  // Hosts that exist: size classes.
  store.put("racks", "capabilities", "capabilities", {
    images: ["existing"],
    sizeClasses: [
      { name: "box", cpus: 2, memoryMb: 4096, diskGb: 40 },
      { name: "worker", cpus: 1, memoryMb: 2048, diskGb: 20 },
    ],
    limits: { cpus: 2, memoryMb: 4096, diskGb: 40 },
    networks: [],
    features: [],
  });
  return store;
}
