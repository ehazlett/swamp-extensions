/**
 * One member's swamp binary, changed for another known build. The new binary
 * is copied and checked beside the one in place, with the serve running
 * ({@link switchBuild}), then takes its place with the serve stopped; the old
 * one is kept until the caller says that it may go ({@link discardBuild}).
 * `bootstrap` starts and verifies the serve either way. The caller's settings
 * name the build the member is to run after the call.
 */
import { z } from "npm:zod@4";
import { ask, BackupError, done, look, reach } from "./backup.ts";
import { staged } from "./install.ts";
import type { Runtime } from "./runtime.ts";
import { type Build, pinOf } from "./state.ts";

/** Why a switch did not happen: the helper's word, or ours. No secret. */
export class UpgradeError extends Error {
  constructor(readonly code: string) {
    super("member upgrade: " + code);
  }
}
const named = (error: unknown) => {
  throw error instanceof BackupError ? new UpgradeError(error.code) : error;
};

/**
 * Put the settings' build in place of `from`. `switching` is called once the
 * new binary is checked, on the member, beside the old one, and before
 * anything is changed: what it throws leaves the member as it is. A member
 * that has the new binary already keeps it, and `switching` is not called.
 */
export function switchBuild(
  input: unknown,
  r: Runtime,
  from: Build,
  switching: () => Promise<void>,
): Promise<void> {
  const to = pinOf(r.config);
  return (async () => {
    // Beside the old one. The serve runs on.
    const copied = await reach(input, r, async (c) => {
      const g = await look(c);
      if (g.binary === to.binary) return false;
      if (g.binary !== from.binary) throw new UpgradeError("another-build");
      await staged(c, to, r.sources);
      return true;
    });
    if (!copied) return;
    // The member's journal is not held here: the caller backs up now.
    await switching();
    await reach(
      input,
      r,
      (c) => ask(c, done, "switch", to.binary, from.binary),
    );
  })().catch(named);
}

/**
 * Put the settings' build back, from the copy a switch kept. False when there
 * is none: `restoreMember` and `mendMember` install it from the archive. The
 * serve is left stopped when its binary changed.
 */
export function switchBack(input: unknown, r: Runtime): Promise<boolean> {
  return reach(input, r, async (c) => {
    const reply = await ask(
      c,
      z.strictObject({ kept: z.boolean() }),
      "switch-back",
      pinOf(r.config).binary,
    );
    return reply.kept;
  }).catch(named);
}

/** The binary that is not used any more goes. */
export async function discardBuild(input: unknown, r: Runtime) {
  await reach(input, r, (c) => ask(c, done, "discard")).catch(named);
}
