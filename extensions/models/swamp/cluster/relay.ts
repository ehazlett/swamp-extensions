/**
 * Test rig: the scenarios run in the sandbox process, and every call they
 * make on their swamp context (`runModel`, `readModelData`, a vault read) is
 * made inside swamp by the `relay` method of relay_behavior.ts, with the
 * method's own context. The provider and `@swamp/ssh` are real behaviors of a
 * real swamp repo behind `runModel`. swamp allows 100 `runModel` calls in one
 * execution, so a relay run serves a bounded number and the next call starts
 * a new one.
 */
import type { Context } from "./provider.ts";

type RunOptions = Parameters<NonNullable<Context["runModel"]>>[0];
export type Call =
  | { op: "runModel"; options: RunOptions }
  | { op: "readModelData"; behavior: string; spec?: string }
  | { op: "queryData"; predicate: string }
  | { op: "vault"; vault: string; key: string };
export type Reply = { ok: boolean; value?: unknown; message?: string };
/** What the relay run is told next: a call, or to end. */
export type Next = { call: Call } | { stop: true };

/** The `runModel` calls one relay run may cause. Under swamp's 100. */
export const RELAY_BUDGET = 90;

interface Pending {
  call: Call;
  cost: number;
  resolve: (reply: Reply) => void;
}

export class Relay {
  /** swamp processes started so far. */
  runs = 0;
  #queue: Pending[] = [];
  #current: Pending | null = null;
  #waiting: ((next: Next) => void) | null = null;
  #left = 0;
  #child: Promise<void> | null = null;
  #output: string[] = [];
  #server: Deno.HttpServer<Deno.NetAddr>;
  #stopped = false;

  /**
   * `run` starts one relay run and resolves with what it printed. `cost` is
   * how many `runModel` calls a call may cause, its own nested ones included.
   */
  constructor(
    private readonly run: (url: string) => Promise<string>,
    private readonly cost: (call: Call) => number,
  ) {
    this.#server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, async (req) => {
      const reply: Reply | null = await req.json();
      if (reply && this.#current) {
        this.#current.resolve(reply);
        this.#current = null;
      }
      const next = await new Promise<Next>((resolve) => {
        this.#waiting = resolve;
        this.#pump();
      });
      return Response.json(next);
    });
  }
  /** Everything the relay runs printed, for the secret scan. */
  output() {
    return this.#output.join("\n");
  }
  #pump() {
    if (!this.#waiting || this.#current) return;
    const next = this.#queue[0];
    if (
      this.#stopped || this.#left < 0 || (next && next.cost > this.#left)
    ) {
      // This run is spent: end it. The next call starts another.
      this.#left = 0;
      this.#waiting({ stop: true });
      this.#waiting = null;
      return;
    }
    if (!next) return;
    this.#current = this.#queue.shift()!;
    this.#left -= next.cost;
    this.#waiting({ call: next.call });
    this.#waiting = null;
  }
  #spawn() {
    this.#left = RELAY_BUDGET;
    this.runs++;
    const url = "http://127.0.0.1:" + this.#server.addr.port;
    this.#child = this.run(url).then((output) => {
      this.#output.push(output);
    }).finally(() => {
      this.#child = null;
      // A run that died leaves its call unanswered.
      this.#current?.resolve({ ok: false, message: "the relay run ended" });
      this.#current = null;
      if (this.#queue.length && !this.#stopped) this.#spawn();
    });
  }
  #call(call: Call) {
    return new Promise<Reply>((resolve) => {
      this.#queue.push({ call, cost: this.cost(call), resolve });
      if (!this.#child) this.#spawn();
      else this.#pump();
    });
  }
  /** What the steps said they were doing. */
  readonly said: string[] = [];
  /** End the current relay run, so the next call starts a new process. */
  async recycle() {
    if (!this.#child) return;
    this.#left = -1;
    this.#pump();
    await this.#child;
  }
  async stop() {
    this.#stopped = true;
    this.#pump();
    await this.#child;
    await this.#server.shutdown();
  }
  /** The scenarios' side: a swamp context whose calls happen inside swamp. */
  readonly context: Required<Context> = {
    logger: {
      info: (message, props = {}) => {
        this.said.push(
          message.replace(/\{(\w+)\}/g, (_, name) => String(props[name])),
        );
      },
    },
    runModel: async (options) => {
      const reply = await this.#call({ op: "runModel", options });
      if (!reply.ok) throw new Error("relay: " + reply.message);
      return reply.value as Awaited<
        ReturnType<NonNullable<Context["runModel"]>>
      >;
    },
    readModelData: async (behavior, spec) => {
      const reply = await this.#call({ op: "readModelData", behavior, spec });
      if (!reply.ok) throw new Error("relay: " + reply.message);
      return reply.value as Awaited<ReturnType<Context["readModelData"]>>;
    },
    queryData: async (predicate) => {
      const reply = await this.#call({ op: "queryData", predicate });
      if (!reply.ok) throw new Error("relay: " + reply.message);
      return reply.value as unknown[];
    },
    vaultService: {
      get: async (vault, key) => {
        const reply = await this.#call({ op: "vault", vault, key });
        if (!reply.ok) throw new Error("relay: vault read failed");
        return reply.value as string;
      },
    },
  };
}
