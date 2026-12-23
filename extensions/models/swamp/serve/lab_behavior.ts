/**
 * Test rig: the behavior `check_serve.ts` runs inside the scratch swamp repo.
 * `relay` makes the SSH calls of the scenarios with the real
 * `sshRemote(context)`. `compose` runs the composed serve behavior with
 * nothing but its context, in one execution.
 */
import assert from "node:assert/strict";
import { z } from "npm:zod@4";
import { model as unbound, serveModel, sshRemote } from "./serve.ts";
import { type Bench, benchArgs, lab } from "./lab.ts";
import { type Call, type Next, RELAY_CALLS, type Reply } from "./relay.ts";

const result = z.strictObject({
  calls: z.int(),
  status: z.string().optional(),
});
type Context = Parameters<typeof sshRemote>[0] & {
  writeResource: (
    spec: string,
    name: string,
    value: z.infer<typeof result>,
  ) => Promise<unknown>;
};

async function perform(context: Context, call: Call): Promise<Reply> {
  const remote = sshRemote(context);
  try {
    switch (call.op) {
      case "verify":
        await remote.verify(call.target);
        return { ok: true };
      case "exec":
        return {
          ok: true,
          stdout: await remote.exec(
            call.target,
            call.argv,
            call.timeoutMs,
            call.options,
          ),
        };
      case "copy":
        await remote.copy(
          call.target,
          call.file,
          await Deno.readFile(call.src),
          call.timeoutMs,
        );
        return { ok: true };
    }
  } catch (error) {
    return { ok: false, message: String((error as Error).message) };
  }
}

/** The whole of scenario "behavior writes a sanitized observation ...". */
async function composed(bench: Bench, context: Context) {
  let calls = 0;
  await lab(bench, async (l) => {
    const ctx = {
      ...context,
      writeResource: (_spec: string, name: string, data: unknown) => {
        l.logs.push(JSON.stringify(data));
        return Promise.resolve({ name });
      },
    };
    await assert.rejects(
      () => unbound.methods.bootstrap.execute(l.request, ctx),
      /private runtime/,
    );
    assert.equal(l.calls.length, 0);
    // With no remote and no delivery of its own, the behavior uses
    // @swamp/ssh from its context and reads the target's key from the vault
    // the target names. Only the Hub is the test's.
    const { remote: _, deliverSecret: __, ...rig } = l.rig;
    const op = serveModel(rig).methods.bootstrap;
    assert.deepEqual((await op.execute(l.request, ctx)).dataHandles, [{
      name: "member",
    }]);
    const written = JSON.parse(l.logs.at(-1)!);
    assert.equal(written.status, "ready");
    assert.deepEqual(Object.keys(written).sort(), [
      "enrollment",
      "guest",
      "instanceId",
      "memberId",
      "phase",
      "reason",
      "serve",
      "simulated",
      "status",
      "synthetic",
      "userContent",
      "version",
      "visibility",
    ]);
    // swamp may add its own keys to the arguments. Another target is still
    // refused, before any command.
    const again = serveModel(l.rig).methods.bootstrap;
    await again.execute({ ...l.request, extra: true }, ctx);
    assert.equal(JSON.parse(l.logs.at(-1)!).status, "ready");
    const before = l.calls.length;
    await again.execute(
      { ...l.request, target: { ...l.target, host: "other" } },
      ctx,
    );
    assert.equal(JSON.parse(l.logs.at(-1)!).status, "blocked");
    assert.equal(l.calls.length, before);
    calls = l.sshCalls;
  });
  return calls;
}

export const model = {
  type: "@test/serve-lab",
  version: "2026.12.18.1",
  globalArguments: z.strictObject({}),
  resources: {
    result: {
      description: "What a test run did",
      schema: result,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    relay: {
      description: "Make the SSH calls a test asks for, through @swamp/ssh",
      arguments: z.object({ url: z.string().startsWith("http://127.0.0.1:") }),
      async execute(input: { url: string }, context: Context) {
        let reply: Reply | null = null;
        let calls = 0;
        for (; calls <= RELAY_CALLS; calls++) {
          const response = await fetch(input.url, {
            method: "POST",
            body: JSON.stringify(reply),
          });
          const next: Next = await response.json();
          if ("stop" in next) break;
          reply = await perform(context, next.call);
        }
        const handle = await context.writeResource("result", "relay", {
          calls,
        });
        return { dataHandles: [handle] };
      },
    },
    compose: {
      description: "Run the composed serve behavior in this one execution",
      arguments: benchArgs,
      async execute(input: z.infer<typeof benchArgs>, context: Context) {
        const bench = { ...benchArgs.parse(input), remote: sshRemote(context) };
        const calls = await composed(bench, context);
        const handle = await context.writeResource("result", "compose", {
          calls,
          status: "ready",
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
