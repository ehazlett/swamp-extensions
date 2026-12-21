/**
 * Test rig: the scenarios run in the sandbox process, and every SSH call
 * they cause is made inside swamp by the `relay` method of lab_behavior.ts,
 * with the real `sshRemote(context)`. swamp allows 100 `runModel` calls in one
 * execution, so a relay run serves a bounded number of calls and the next
 * call starts a new one.
 */
import type { SshTarget } from "../../provider/contract/contract.ts";
import type { ExecOptions } from "./remote.ts";
import type { Remote, RemoteFile } from "./serve.ts";

export type Call =
  | { op: "verify"; target: SshTarget }
  | {
    op: "exec";
    target: SshTarget;
    argv: string[];
    timeoutMs: number;
    options?: ExecOptions;
  }
  | {
    op: "copy";
    target: SshTarget;
    file: RemoteFile;
    src: string;
    timeoutMs: number;
  };
export type Reply = { ok: boolean; stdout?: string; message?: string };
/** What the relay run is told next: a call, or to end. */
export type Next = { call: Call } | { stop: true };

/** Calls one relay run serves. Under swamp's limit of 100. */
export const RELAY_CALLS = 90;
/**
 * How long one relay run takes new calls. A run is a swamp process its
 * caller may bound (check_member.ts kills any after 5 min): an older run is
 * ended between calls and the next call starts a new one, however few
 * calls it served. On a slow machine a check's waits alone can outlast it.
 */
export const RELAY_AGE_MS = 240000;

interface Pending {
  call: Call;
  resolve: (reply: Reply) => void;
}

export class Relay {
  /** Every `@swamp/ssh` call made so far. */
  calls = 0;
  /** swamp processes started so far. */
  runs = 0;
  #queue: Pending[] = [];
  #current: Pending | null = null;
  #waiting: ((next: Next) => void) | null = null;
  #left = 0;
  #born = 0;
  #child: Promise<void> | null = null;
  #output: string[] = [];
  #server: Deno.HttpServer<Deno.NetAddr>;
  #dir: string;
  #stopped = false;

  /** `run` starts one relay run and resolves with its output when it ends. */
  constructor(
    dir: string,
    private readonly run: (url: string) => Promise<string>,
  ) {
    this.#dir = dir;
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
      if (this.#left <= 0 || this.#stopped) {
        return Response.json({ stop: true } satisfies Next);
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
    if (this.#stopped && this.#waiting) {
      this.#waiting({ stop: true });
      this.#waiting = null;
      return;
    }
    if (!this.#waiting || this.#current || !this.#queue.length) return;
    if (performance.now() - this.#born > RELAY_AGE_MS) {
      // Too old for another call: end it, and the next run takes the queue.
      this.#left = 0;
      this.#waiting({ stop: true });
      this.#waiting = null;
      return;
    }
    this.#current = this.#queue.shift()!;
    this.#left--;
    this.calls++;
    this.#waiting({ call: this.#current.call });
    this.#waiting = null;
  }
  #spawn() {
    this.#left = RELAY_CALLS;
    this.#born = performance.now();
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
      this.#queue.push({ call, resolve });
      if (!this.#child) this.#spawn();
      else this.#pump();
    });
  }
  /**
   * Have a relay run connected with at least `calls` left, so that the next
   * calls do not wait for swamp to start. For scenarios with a short deadline.
   */
  async reserve(calls: number) {
    // A young run too: one recycled for its age mid-scenario would start
    // swamp inside the scenario's deadline.
    const old = performance.now() - this.#born > RELAY_AGE_MS / 2;
    if (this.#child && (this.#left < calls || old)) await this.stop(false);
    if (!this.#child) this.#spawn();
    while (!this.#waiting) await new Promise((r) => setTimeout(r, 20));
  }
  async stop(final = true) {
    this.#stopped = true;
    this.#pump();
    await this.#child;
    this.#stopped = final;
    if (final) await this.#server.shutdown();
  }
  /** The scenarios' side of the relay. */
  readonly remote: Remote = {
    verify: async (target) => {
      const reply = await this.#call({ op: "verify", target });
      if (!reply.ok) throw new Error("verify failed: " + reply.message);
    },
    exec: async (target, argv, timeoutMs, options) => {
      const reply = await this.#call({
        op: "exec",
        target,
        argv,
        timeoutMs,
        options,
      });
      if (!reply.ok || reply.stdout === undefined) {
        throw new Error("exec failed: " + reply.message);
      }
      return reply.stdout;
    },
    copy: async (target, file, data, timeoutMs) => {
      const src = this.#dir + "/relay-" + crypto.randomUUID();
      await Deno.writeFile(src, data, { mode: 0o600 });
      try {
        const reply = await this.#call({
          op: "copy",
          target,
          file,
          src,
          timeoutMs,
        });
        if (!reply.ok) throw new Error("copy failed: " + reply.message);
      } finally {
        await Deno.remove(src);
      }
    },
  };
}
