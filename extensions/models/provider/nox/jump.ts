/**
 * The key the provider shows Nox's jump host, when nobody gave it one. It is
 * made once, in the provider's private state directory, since `ssh` reads it
 * from a file there. Its public half goes into the token user's key library,
 * which is what the jump host admits. It opens no machine: each still checks
 * its own key.
 */
import { fingerprint } from "../contract/contract.ts";
import type { Client } from "./client.ts";
import { generateKey, publicKeyOf, register } from "./keys.ts";
import { digest, ProviderError, requireSafe } from "./state.ts";

export const jumpKeyFile = (stateDir: string) => stateDir + "/jump-key";

async function load(path: string) {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  requireSafe(
    info.isFile && ((info.mode ?? 0) & 0o077) === 0,
    "invalid jump host key",
  );
  const privateKey = await Deno.readTextFile(path);
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}

/** The key, made when there is none. Of two that make it at once, one wins. */
async function made(stateDir: string) {
  const path = jumpKeyFile(stateDir);
  const there = await load(path);
  if (there) return there;
  const draft = path + "." + crypto.randomUUID();
  try {
    await Deno.writeTextFile(draft, (await generateKey()).privateKey, {
      createNew: true,
      mode: 0o600,
    });
    await Deno.link(draft, path).catch((e) => {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    });
  } finally {
    await Deno.remove(draft).catch(() => {});
  }
  const pair = await load(path);
  requireSafe(pair, "invalid jump host key");
  return pair;
}

/** Have Nox's jump host admit the provider. Returns the key's file. */
export async function ensureJumpKey(client: Client, stateDir: string) {
  let pair;
  try {
    pair = await made(stateDir);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("jump host key not stored");
  }
  // Named by the key, so that two providers of one name never collide.
  const print = await digest(await fingerprint(pair.publicKey));
  await register(client, "", pair, "aster-jump-" + print.slice(0, 16));
  return jumpKeyFile(stateDir);
}
