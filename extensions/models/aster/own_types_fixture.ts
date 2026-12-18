// Test helper: a method context that records what a method writes.
export function recorder(globalArgs: unknown, vaults?: string[]) {
  const written: { spec: string; name: string; data: unknown }[] = [];
  return {
    written,
    context: {
      globalArgs,
      ...(vaults ? { vaultService: { getVaultNames: () => vaults } } : {}),
      writeResource(spec: string, name: string, data: unknown) {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
  };
}
