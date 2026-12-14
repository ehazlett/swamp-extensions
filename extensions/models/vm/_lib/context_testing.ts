/** Minimal in-memory context that mimics swamp's data APIs for one behavior. */
export function fakeCtx<G>(name: string, globalArgs: G) {
  const store = new Map<
    string,
    { spec: string; data: Record<string, unknown> }
  >();
  return {
    store,
    ctx: {
      globalArgs,
      definition: { name },
      logger: { info() {}, warning() {} },
      writeResource: (
        spec: string,
        inst: string,
        data: Record<string, unknown>,
      ) => {
        store.set(inst, { spec, data });
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) =>
        Promise.resolve(store.get(inst)?.data ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      readModelData: (_model: string, spec?: string) =>
        Promise.resolve(
          [...store.entries()].filter(([, v]) => !spec || v.spec === spec).map((
            [n, v],
          ) => ({
            name: n,
            attributes: v.data,
          })),
        ),
    },
  };
}
