import { z } from "npm:zod@4";
import {
  operationHandle,
  sshTarget,
} from "../../provider/contract/contract.ts";
import { binding, bytes, digest, hash, id, release } from "../serve/state.ts";

export class Refusal extends Error {}
export function requireApply(
  condition: unknown,
  reason: string,
): asserts condition {
  if (!condition) throw new Refusal(reason);
}
export const checksum = (value: unknown) =>
  digest(bytes(JSON.stringify(value)));
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const check = z.enum(["unchecked", "pending", "verified", "failed"]);
export const observation = z.strictObject({
  schemaVersion: z.literal(2),
  /** False under the live setting: a real Hub, a real member. */
  simulated: z.boolean(),
  /** False under the live setting: the pinned release, not test pins. */
  synthetic: z.boolean(),
  applyRunId: id,
  generation: id.nullable(),
  fingerprint: hash.nullable(),
  provider: name.nullable(),
  vmName: name.nullable(),
  resolvedVersion: z.literal(release.version).nullable(),
  providerBinding: hash.nullable(),
  /** Derived from the provider's own id, which `providerId` holds. */
  machineId: id.nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  /** The provider operation that made the machine, when it had one. */
  operationId: z.string().min(1).max(128).nullable(),
  memberId: id.nullable(),
  instanceId: id.nullable(),
  smokeRunId: id.nullable(),
  marker: hash.nullable(),
  digest: hash.nullable(),
  guest: check,
  serve: check,
  enrollment: check,
  visibility: check,
  smoke: check,
  placement: check,
  status: z.enum(["progress", "pending", "blocked", "verified"]),
  phase: z.enum([
    "validate",
    "claim",
    "propose",
    "ensure",
    "bootstrap",
    "smoke",
    "finalize",
  ]),
  reason: z.string().max(160),
});
export type Observation = z.infer<typeof observation>;
export function empty(applyRunId: string): Observation {
  return {
    schemaVersion: 2,
    simulated: true,
    synthetic: true,
    applyRunId,
    generation: null,
    fingerprint: null,
    provider: null,
    vmName: null,
    resolvedVersion: null,
    providerBinding: null,
    machineId: null,
    providerId: null,
    operationId: null,
    memberId: null,
    instanceId: null,
    smokeRunId: null,
    marker: null,
    digest: null,
    guest: "unchecked",
    serve: "unchecked",
    enrollment: "unchecked",
    visibility: "unchecked",
    smoke: "unchecked",
    placement: "unchecked",
    status: "progress",
    phase: "validate",
    reason: "",
  };
}
export const journal = z.strictObject({
  version: z.literal(2),
  scope: hash,
  attempt: observation.nullable(),
  owner: z.strictObject({ run: id, generation: id }).nullable(),
  binding: binding.nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  /** Saved before the first poll of the operation. */
  operation: operationHandle.nullable(),
  /** The SSH target the provider handed over. It holds no key. */
  target: sshTarget.nullable(),
  memberId: id.nullable(),
  initialization: z.enum(["new", "creating", "ready"]),
  challenge: hash.nullable(),
});
export type State = z.infer<typeof journal>;
export async function privateBytes(path: string, limit = 65536) {
  const info = await Deno.lstat(path);
  requireApply(
    info.isFile && info.nlink === 1 &&
      info.uid ===
        (await Deno.lstat(path.slice(0, path.lastIndexOf("/")))).uid &&
      (info.mode! & 0o777) === 0o600 && info.size <= limit,
    "unsafe file",
  );
  return await Deno.readFile(path);
}
export async function read(path: string) {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    await privateBytes(path),
  );
  const parsed: unknown = JSON.parse(raw);
  // Our initializer writes compact JSON. Reject duplicate keys and edited encodings.
  requireApply(JSON.stringify(parsed) === raw, "noncanonical state");
  return parsed;
}
export async function write(path: string, data: Uint8Array) {
  await Deno.writeFile(path, data, { mode: 0o600, createNew: true });
  using file = await Deno.open(path, { write: true });
  await file.sync();
}
export async function save(root: string, state: State) {
  const data = journal.parse(state);
  const tmp = root + "/" + crypto.randomUUID() + ".tmp";
  await write(
    tmp,
    bytes(JSON.stringify({ data, checksum: await checksum(data) })),
  );
  await Deno.rename(tmp, root + "/controller.json");
  using dir = await Deno.open(root, { read: true });
  await dir.sync();
}
export async function load(root: string) {
  const { data, checksum: sum } = z.strictObject({
    data: journal,
    checksum: hash,
  }).parse(await read(root + "/controller.json"));
  requireApply(sum === await checksum(data), "corrupt controller checkpoint");
  return data;
}
export async function locked<T>(root: string, fn: (s: State) => Promise<T>) {
  const info = await Deno.lstat(root);
  requireApply(
    root.startsWith("/") && info.isDirectory && info.uid !== null &&
      (info.mode! & 0o777) === 0o700,
    "unsafe root",
  );
  await privateBytes(root + "/lock", 0);
  using lock = await Deno.open(root + "/lock", { read: true });
  requireApply(lock.tryLock(true), "controller busy");
  return await fn(await load(root));
}
export function owns(s: State, run: string, generation: string | null) {
  return s.owner?.run === run && s.owner.generation === generation &&
    s.attempt?.applyRunId === run && s.attempt.generation === generation;
}

// Operator-only recovery after stopping the executor and reconciling outstanding
// effects. No workflow method exposes this operation or attempts a timed takeover.
export function releaseReconciled(
  root: string,
  run: string,
  generation: string,
) {
  return locked(root, async (state) => {
    requireApply(owns(state, run, generation) && state.attempt, "stale claim");
    state.attempt.status = "blocked";
    state.attempt.reason = "interrupted apply reconciled";
    state.owner = null;
    state.challenge = null;
    await save(root, state);
  });
}
