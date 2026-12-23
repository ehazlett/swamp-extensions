/**
 * A machine's new SSH key. The old key stays on the VM until a login with the
 * new one worked and the machine's vault key holds it, so whatever cuts a
 * rotation off, the key found there opens the machine. Up to `swap` it can be
 * taken back; from `remove` on it only goes forward.
 *
 * add     the new key is stored, registered with Nox and put on the VM
 * prove   a login with the new key alone
 * swap    the new key replaces the old one in the vault
 * remove  the old key is taken off the VM
 * refuse  a login with the old key is refused, one with the new one is not
 * tidy    the old key leaves the library, and both waiting copies the vault
 * undo    the new key is taken back: the old one never stopped working
 */
import { fingerprint, type SshTarget } from "../contract/contract.ts";
import { type LoginAnswer, tryLogin } from "../contract/ssh_session.ts";
import { type Client, problem, retryable } from "./client.ts";
import {
  generateKey,
  type Keys,
  otherName,
  register,
  removeKey,
  type Stores,
} from "./keys.ts";
import {
  bound,
  credentialChecked,
  located,
  owned,
  poll,
  type Vm,
  vmPath,
} from "./reconcile.ts";
import {
  id as runIdOf,
  type LibraryKey,
  ProviderError,
  requireSafe,
  type Rotation,
  type Session,
} from "./state.ts";

/** Replaced by tests that have no machine to log in to. */
export const logins: {
  attempt(target: SshTarget, key: string): Promise<LoginAnswer>;
} = { attempt: tryLogin };

/** What a rotation works with, besides the machine's state. */
export interface Rotating {
  client: Client;
  s: Session;
  stores: Stores;
  /** The machine's SSH target, and the vault key it names. */
  reach(vm: Vm): Promise<{ target: SshTarget; live: Keys }>;
}

/** Tries of a login, a few seconds apart, before the answer counts. */
const TRIES = 3;
export const pause = { ms: 2000 };

type Bound = Extract<Session["state"], { status: "bound" }>;

/**
 * Start the rotation, or go on with the open one. One that ended with its new
 * key taken back starts over.
 */
export async function rotate(r: Rotating, id: string) {
  const state = bound(r.s);
  if (!state.rotation && state.rotated?.id === id && !state.rotated.reason) {
    return { reason: null, left: [] };
  }
  requireSafe(
    (!state.action || state.action.done) &&
      (!state.rotation || state.rotation.id === id),
    "operation in progress",
  );
  if (!state.rotation) {
    const { vm } = owned(
      r.s.config,
      await located(r.client, state.machineId),
      state,
    );
    requireSafe(vm.state === "running", "machine is not running");
    await r.reach(vm);
    const { rotated: _, ...rest } = state;
    await r.s.save({
      ...rest,
      rotation: {
        id,
        step: "add",
        next: null,
        old: null,
        run: null,
        reason: null,
      },
    });
  }
  return await rotating(r, id);
}

/**
 * Go as far as it goes now. Null while something is waited for; else how it
 * ended, and what the vault could not let go of.
 */
export async function rotating(
  r: Rotating,
  id: string,
): Promise<{ reason: string | null; left: string[] } | null> {
  const left: string[] = [];
  for (;;) {
    const state = bound(r.s);
    if (!state.rotation) {
      requireSafe(state.rotated?.id === id, "unknown operation");
      return { reason: state.rotated.reason, left };
    }
    requireSafe(state.rotation.id === id, "unknown operation");
    if (!await STEPS[state.rotation.step](r, state, state.rotation, left)) {
      return null;
    }
  }
}

type Step = (
  r: Rotating,
  state: Bound,
  open: Rotation,
  left: string[],
) => Promise<boolean>;

function save(
  r: Rotating,
  state: Bound,
  open: Rotation,
  to: Partial<Rotation>,
) {
  return r.s.save({ ...state, rotation: { ...open, ...to } });
}

/** The VM, verified to be the machine's, with no key but the rotation's. */
async function vmOf(r: Rotating, state: Bound) {
  return owned(r.s.config, await located(r.client, state.machineId), state).vm;
}
const has = (vm: Vm, print: string) =>
  vm.keys?.keys.find((k) => k.fingerprint === print);

/** Give the new key up: it goes, and `reason` is how the rotation ended. */
async function giveUp(
  r: Rotating,
  state: Bound,
  open: Rotation,
  reason: string,
) {
  await save(r, state, open, { step: "undo", run: null, reason });
  return true;
}

/**
 * One look at the run that changes the VM's keys. `none` when no run is
 * known: the VM's own list then says whether one is needed.
 */
async function ran(r: Rotating, open: Rotation) {
  if (!open.run) return "none" as const;
  const { id, action, name } = open.run;
  const run = await poll(r.client, id, {
    workflow: "vm-keys",
    name,
    action,
  }, "key");
  return run.status;
}

/** Send a change of the VM's keys, and save the run it started. */
async function change(
  r: Rotating,
  state: Bound,
  open: Rotation,
  vm: Vm,
  action: "add" | "remove",
  what: string,
) {
  for (let attempt = 0;; attempt++) {
    const reply = credentialChecked(
      action === "add"
        ? await r.client.send("POST", vmPath(vm) + "/keys", { keyId: what })
        : await r.client.send(
          "DELETE",
          vmPath(vm) + "/keys/" + encodeURIComponent(what),
        ),
    );
    if (retryable(reply)) {
      await r.client.pause(attempt);
      continue;
    }
    const answer = runIdOf.safeParse(
      (reply?.body as { runId?: unknown } | null)?.runId,
    );
    if (reply && reply.status < 300 && answer.success) {
      await save(r, state, open, {
        run: { id: answer.data, action, name: vm.name },
      });
      return "sent" as const;
    }
    // Lost, or Nox has it already: the VM's own list says which, later.
    const code = problem(reply);
    if (
      !reply || reply.status >= 500 || code === "key_exists" ||
      (action === "remove" && code === "unknown_key")
    ) return "sent" as const;
    return "refused" as const;
  }
}

/** The answer to one key, asked a few times before a wrong one counts. */
async function answers(
  target: SshTarget,
  keys: Keys,
  wanted: LoginAnswer,
): Promise<LoginAnswer> {
  const pair = await keys.load();
  requireSafe(pair, "SSH private key missing");
  let answer: LoginAnswer = "unclear";
  for (let i = 0; i < TRIES; i++) {
    if (i) await new Promise((r) => setTimeout(r, pause.ms));
    answer = await logins.attempt(target, pair.privateKey);
    if (answer === wanted) break;
  }
  return answer;
}

const printOf = async (keys: Keys) => {
  const pair = await keys.load();
  return pair && await fingerprint(pair.publicKey);
};

const STEPS: Record<Rotation["step"], Step> = {
  async add(r, state, open) {
    const machine = r.s.config.name;
    if (!open.next) {
      // Whatever waits there was never registered: it is overwritten.
      const pair = await generateKey();
      await r.stores.next.save(pair);
      await save(r, state, open, {
        next: {
          id: null,
          fingerprint: await fingerprint(pair.publicKey),
          name: otherName(machine, state.key.name),
        },
      });
      return true;
    }
    const { next } = open;
    if (!next.id) {
      const pair = await r.stores.next.load();
      requireSafe(
        pair && await fingerprint(pair.publicKey) === next.fingerprint,
        "SSH private key mismatch",
      );
      const { id } = await register(r.client, machine, pair, next.name);
      await save(r, state, open, { next: { ...next, id } });
      return true;
    }
    const run = await ran(r, open);
    if (run === "failed") {
      return giveUp(r, state, open, "the new key could not be added");
    }
    if (run === "pending") return false;
    const vm = await vmOf(r, state);
    requireSafe(vm.state === "running", "machine is not running");
    if (has(vm, next.fingerprint)) {
      if (vm.keys?.status === "error") {
        return giveUp(r, state, open, "the new key could not be added");
      }
      if (vm.keys?.status !== "in-sync") return false;
      await save(r, state, open, { step: "prove", run: null });
      return true;
    }
    // Its run ended, and the list is still to follow.
    if (run === "succeeded") return false;
    if (await change(r, state, open, vm, "add", next.id) === "refused") {
      return giveUp(r, state, open, "Nox refused the new key");
    }
    return false;
  },

  async prove(r, state, open) {
    const { target } = await r.reach(await vmOf(r, state));
    const answer = await answers(target, r.stores.next, "accepted");
    if (answer === "refused") {
      return giveUp(r, state, open, "the machine refuses the new key");
    }
    if (answer !== "accepted") return false;
    await save(r, state, open, { step: "swap" });
    return true;
  },

  async swap(r, state, open) {
    const { next } = open;
    requireSafe(next?.id, "invalid provider state");
    const { live } = await r.reach(await vmOf(r, state));
    const pair = await r.stores.next.load();
    requireSafe(
      pair && await fingerprint(pair.publicKey) === next.fingerprint,
      "SSH private key mismatch",
    );
    const held = await live.load();
    const print = held && await fingerprint(held.publicKey);
    if (print !== next.fingerprint) {
      requireSafe(
        held && print === state.key.fingerprint,
        "SSH private key mismatch",
      );
      await r.stores.old.save(held);
      await live.save(pair);
    }
    const key: LibraryKey = { ...next, id: next.id };
    await r.s.save({
      ...state,
      key,
      rotation: { ...open, step: "remove", next: null, old: state.key },
    });
    return true;
  },

  async remove(r, state, open) {
    requireSafe(open.old, "invalid provider state");
    const run = await ran(r, open);
    if (run === "failed") {
      // Forgotten, so that the next step sends it again.
      await save(r, state, open, { run: null });
      throw new ProviderError("the old key could not be removed");
    }
    if (run === "pending") return false;
    const vm = await vmOf(r, state);
    const entry = has(vm, open.old.fingerprint);
    if (!entry) {
      if (vm.keys?.status !== "in-sync") return false;
      await save(r, state, open, { step: "refuse", run: null });
      return true;
    }
    if (run === "succeeded") return false;
    requireSafe(entry.label, "invalid inventory");
    requireSafe(
      await change(r, state, open, vm, "remove", entry.label) === "sent",
      "the old key could not be removed",
    );
    return false;
  },

  async refuse(r, state, open) {
    const { target, live } = await r.reach(await vmOf(r, state));
    if (await answers(target, live, "accepted") !== "accepted") return false;
    if (await printOf(r.stores.old)) {
      const answer = await answers(target, r.stores.old, "refused");
      requireSafe(
        answer !== "accepted",
        "the machine still takes the old key",
      );
      if (answer !== "refused") return false;
    }
    await save(r, state, open, { step: "tidy" });
    return true;
  },

  async tidy(r, state, open, left) {
    await removeKey(r.client, r.s.config.name, open.old, r.stores.own);
    left.push(...await r.stores.next.discard());
    left.push(...await r.stores.old.discard());
    const { rotation: _, ...rest } = state;
    await r.s.save({ ...rest, rotated: { id: open.id, reason: null } });
    return true;
  },

  async undo(r, state, open, left) {
    const { next } = open;
    if (next) {
      const run = await ran(r, open);
      if (run === "failed") {
        await save(r, state, open, { run: null });
        throw new ProviderError("the new key could not be taken back");
      }
      if (run === "pending") return false;
      const entry = has(await vmOf(r, state), next.fingerprint);
      if (entry) {
        if (run === "succeeded") return false;
        requireSafe(entry.label, "invalid inventory");
        const vm = await vmOf(r, state);
        requireSafe(
          await change(r, state, open, vm, "remove", entry.label) === "sent",
          "the new key could not be taken back",
        );
        return false;
      }
      await removeKey(r.client, r.s.config.name, next, r.stores.own);
    }
    left.push(...await r.stores.next.discard());
    const { rotation: _, ...rest } = state;
    await r.s.save({ ...rest, rotated: { id: open.id, reason: open.reason } });
    return true;
  },
};
