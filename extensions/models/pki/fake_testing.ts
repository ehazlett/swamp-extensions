/**
 * Test helpers for the pki behaviors: an in-memory method context and a way
 * to run a method with its arguments parsed.
 *
 * @module
 */
import type { Runner } from "../_lib/host/exec.ts";

/** An in-memory method context: what a method wrote, by resource name. */
export function fakeCtx(name: string, runner?: Runner) {
  const data = new Map<string, Record<string, unknown>>();
  let writes = 0;
  return {
    data,
    writes: () => writes,
    ctx: {
      definition: { name },
      logger: { info: () => {} },
      writeResource: (
        _spec: string,
        n: string,
        d: Record<string, unknown>,
      ) => {
        writes++;
        data.set(n, d);
        return Promise.resolve({ name: n });
      },
      readResource: (n: string) => Promise.resolve(data.get(n) ?? null),
      deleteResource: (n: string) => {
        data.delete(n);
        return Promise.resolve();
      },
      _runner: runner,
    },
  };
}

// deno-lint-ignore no-explicit-any
export const run = (b: any, method: string, args: unknown, ctx: unknown) =>
  b.methods[method].execute(b.methods[method].arguments.parse(args), ctx);
