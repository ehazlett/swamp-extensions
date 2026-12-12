/**
 * A VM's data and how a host observes it: shared by the VM type (its own
 * methods) and the host type's check, which observes every VM on the host in
 * one go and records their status in the host's data.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { ChClient } from "./chapi.ts";
import { fingerprintOfLine } from "../../_lib/host/sshkey.ts";
import { renderAuthorizedKeys } from "./authkeys.ts";
import { DEFAULT_CH_VERSION, DEFAULT_FW_TAG } from "./artifacts.ts";
import {
  type ProcessStatus,
  type Supervisor,
  type SupervisorHandle,
  SupervisorHandleSchema,
} from "./supervisor/mod.ts";

export const VmState = z.enum([
  "created",
  "starting",
  "running",
  "paused",
  "stopping",
  "stopped",
  "failed",
  "absent",
]);

export const VmSchema = z.object({
  name: z.string(),
  host: z.string(),
  worker: z.string().describe("swamp worker to target for this VM's methods"),
  state: VmState,
  vmmState: z.string().nullable(),
  pid: z.number().nullable(),
  supervisor: SupervisorHandleSchema,
  autostart: z.boolean(),
  nested: z.boolean().optional().describe(
    "Nested virtualization is on (the guest can run KVM)",
  ),
  vcpus: z.number(),
  memoryMb: z.number(),
  vmDir: z.string(),
  apiSocket: z.string(),
  vsockSocket: z.string().nullable().describe(
    "Host unix socket for the VM's vsock (nox-agent); null for configs from before vsock",
  ),
  agent: z.object({
    version: z.string(),
    sha256: z.string(),
    staged: z.string().nullable().describe(
      "Update staged for the agent's next start (the guest's next boot)",
    ),
    current: z.boolean().describe("Running the host's build"),
  }).nullable().optional().describe(
    "nox-agent in the guest, as of the last sync (null: none answering)",
  ),
  consoleLog: z.string(),
  disks: z.array(
    z.object({ path: z.string(), serial: z.string(), readonly: z.boolean() }),
  ),
  rootDisk: z.object({ sizeBytes: z.number(), allocatedBytes: z.number() })
    .nullable().optional()
    .describe(
      "The root disk file as of this sync: its size and the space it takes (guest TRIM frees it)",
    ),
  volumes: z.array(
    z.object({ name: z.string(), path: z.string(), serial: z.string() }),
  ).optional()
    .describe(
      "Durable volumes attached to it (their block devices on this host)",
    ),
  nics: z.array(
    z.object({
      tap: z.string(),
      bridge: z.string(),
      mac: z.string(),
      ip: z.string().nullable(),
    }),
  ),
  ip: z.string().nullable(),
  configHash: z.string(),
  launchedConfigHash: z.string().nullable(),
  restartRequired: z.boolean(),
  chVersion: z.string().nullable().describe(
    "cloud-hypervisor version in the applied config (null for an override binary)",
  ),
  firmwareTag: z.string().nullable().describe(
    "Firmware build in the applied config (null for an override)",
  ),
  consoleKey: z.object({ publicKey: z.string(), fingerprint: z.string() })
    .nullable()
    .describe(
      "Public half of the VM's console key (the private half is in the consoleKey resource)",
    ),
  lastError: z.string().nullable(),
  syncedAt: z.string(),
});
export type VmData = z.infer<typeof VmSchema>;

/** Public half of the console key, kept in the VM dir so update/resize keep it in cloud-init. */
export const CONSOLE_PUB = "console.pub";
/** The VM's effective arguments, in its dir on the host it runs on. */
export const SPEC_FILE = "spec.json";

export const UserKeySchema = z.object({
  label: z.string(),
  publicKey: z.string(),
  fingerprint: z.string(),
  addedAt: z.string(),
  addedBy: z.string().nullable(),
});

export const KeysSchema = z.object({
  keys: z.array(UserKeySchema).describe(
    "User SSH keys vm keeps in the guest's authorized_keys",
  ),
  loginUser: z.string().nullable().describe(
    "Guest user whose authorized_keys vm manages",
  ),
  status: z.enum(["in-sync", "pending", "error"]).describe(
    "pending: not applied yet (VM not running); error: the last attempt failed (see lastError)",
  ),
  desiredHash: z.string(),
  appliedHash: z.string().nullable(),
  appliedAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
  driftFixedAt: z.string().nullable().describe(
    "Last time the guest's managed section had been changed by hand and was put back",
  ),
  unmanagedKeys: z.number().describe(
    "Keys in authorized_keys outside the managed section (left alone)",
  ),
  lastError: z.string().nullable(),
});
export type KeysData = z.infer<typeof KeysSchema>;
export type UserKey = z.infer<typeof UserKeySchema>;

async function sha256(s: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0"))
    .join("");
}

/** Hash of what the guest's managed section should hold. Exported for tests. */
export async function keysHash(
  consolePub: string,
  keys: { label: string; publicKey: string }[],
): Promise<string> {
  return (await sha256(
    JSON.stringify([
      consolePub.trim(),
      ...keys.map((k) => [k.label, k.publicKey]),
    ]),
  )).slice(0, 16);
}

/** How long a running VM's applied keys go before the guest is checked again. */
export const KEYS_RECHECK_MINUTES = 60;

/**
 * Does a running VM need a key sync (syncKeys would do something)? Its keys
 * data isn't there yet, isn't in sync with what it should hold, or was last
 * checked too long ago. A VM without a console key has nothing to sync with.
 */
export async function keysDue(
  consolePub: string | null,
  keys: unknown,
  now = Date.now(),
  maxAgeMinutes = KEYS_RECHECK_MINUTES,
): Promise<boolean> {
  if (!consolePub) return false;
  const k = KeysSchema.safeParse(keys);
  if (!k.success) return true;
  const age = k.data.checkedAt ? now - Date.parse(k.data.checkedAt) : Infinity;
  const desired = await keysHash(consolePub, k.data.keys);
  return !(k.data.status === "in-sync" && k.data.appliedHash === desired &&
    age < maxAgeMinutes * 60_000);
}

/**
 * keysDue, by what changed rather than by age: a running VM needs a key sync
 * when the keys it should have changed (or were never applied), or when the
 * guest's authorized_keys no longer holds the managed section as vm would write it
 * (edited by hand). `readGuest` reads that file (null: there's none; undefined:
 * it can't be read, e.g. an agent too old for get), and only then does the old
 * hourly re-check apply. A sync that failed for the same keys is tried again
 * hourly, not every check.
 */
export async function keysDueByChange(
  consolePub: string | null,
  keys: unknown,
  readGuest: (user: string) => Promise<string | null | undefined>,
  now = Date.now(),
): Promise<boolean> {
  if (!consolePub) return false;
  const k = KeysSchema.safeParse(keys);
  if (!k.success) return true;
  const desired = await keysHash(consolePub, k.data.keys);
  const age = k.data.checkedAt ? now - Date.parse(k.data.checkedAt) : Infinity;
  const hourly = age >= KEYS_RECHECK_MINUTES * 60_000;
  if (k.data.status === "error") {
    return k.data.desiredHash !== desired || hourly;
  }
  if (k.data.status !== "in-sync" || k.data.appliedHash !== desired) {
    return true;
  }
  if (!k.data.loginUser) return hourly;
  const current = await readGuest(k.data.loginUser).catch(() => undefined);
  if (current === undefined) return hourly;
  return (await renderAuthorizedKeys(
    current ?? "",
    consolePub,
    k.data.keys,
  )) !== (current ?? "");
}

/** Combine supervisor and VMM state into a single VM state. */
export function deriveState(
  ps: ProcessStatus,
  vmmState: string | null,
): VmData["state"] {
  switch (ps.state) {
    case "running":
      return vmmState === "Paused"
        ? "paused"
        : vmmState === "Running"
        ? "running"
        : "starting";
    case "starting":
      return "starting";
    case "stopping":
      return "stopping";
    case "failed":
      return "failed";
    case "absent":
      return "absent";
    default:
      return "stopped";
  }
}

export async function readText(path: string): Promise<string | null> {
  try {
    return (await Deno.readTextFile(path)).trim();
  } catch {
    return null;
  }
}

/** The worker named by the spec saved in this host's VM dir, if any. */
export async function specWorker(dir: string): Promise<string | undefined> {
  try {
    const w = (JSON.parse(await Deno.readTextFile(`${dir}/${SPEC_FILE}`)) as {
      worker?: unknown;
    }).worker;
    return typeof w === "string" && w ? w : undefined;
  } catch {
    return undefined;
  }
}

export async function readConsolePub(
  dir: string,
): Promise<VmData["consoleKey"]> {
  const publicKey = await readText(`${dir}/${CONSOLE_PUB}`);
  if (!publicKey) return null;
  const fingerprint = await fingerprintOfLine(publicKey);
  return fingerprint ? { publicKey, fingerprint } : null;
}

export interface ObserveVm {
  name: string;
  /** Its runtime dir on this host. */
  dir: string;
  /** From its definition (the spec in its dir wins): who to target, and its size before a config exists. */
  worker?: string;
  vcpus: number;
  memoryMb: number;
  /** Its latest record, for what's kept across observations (the worker, the last error). */
  prev: VmData | null;
  h: SupervisorHandle;
  sup: Supervisor;
  /** cloud-hypervisor's API (tests); else the VM's api.sock. */
  ch?: { info(): Promise<{ state: string }> };
}

/** The VM as this host sees it now (its process, VMM, config and files). Agent info is the caller's. */
/** A disk file's size and the space it takes on the host (null if it isn't there). */
async function fileUsage(
  path: string | undefined,
): Promise<{ sizeBytes: number; allocatedBytes: number } | null> {
  if (!path) return null;
  try {
    const st = await Deno.stat(path);
    return { sizeBytes: st.size, allocatedBytes: (st.blocks ?? 0) * 512 };
  } catch {
    return null;
  }
}

export async function observeVm(o: ObserveVm): Promise<VmData> {
  const { name, dir, prev, h, sup } = o;
  const ps = await sup.status(h);
  let vmmState: string | null = null;
  if (ps.state === "running") {
    const ch = o.ch ?? new ChClient(`${dir}/api.sock`);
    try {
      vmmState = (await ch.info()).state;
    } catch { /* API not up yet */ }
  }
  const state = deriveState(ps, vmmState);
  const configHash = (await readText(`${dir}/config.hash`)) ?? "";
  const launchedConfigHash = await readText(`${dir}/launched.hash`);
  let lastError: string | null = prev?.lastError ?? null;
  if (state === "failed") {
    const tail = (await sup.logs(h, 20)).trim().split("\n").slice(-20).join(
      "\n",
    );
    const hv =
      (await readText(`${dir}/hypervisor.log`))?.split("\n").slice(-10).join(
        "\n",
      ) ?? "";
    lastError = `${ps.detail ?? "failed"} (exit ${
      ps.exitCode ?? "?"
    })\n${hv}\n${tail}`.trim().slice(0, 4000);
  } else if (state === "running") {
    lastError = null;
  }
  let cfg: {
    vcpus: number;
    memoryMb: number;
    disks: VmData["disks"];
    volumes?: VmData["volumes"];
    nics: VmData["nics"];
    chVersion?: string | null;
    firmwareTag?: string | null;
    nested?: boolean;
  } | null = null;
  try {
    cfg = JSON.parse(await Deno.readTextFile(`${dir}/vm-config.json`));
  } catch { /* not created */ }
  const nics = cfg?.nics ?? [];
  return {
    name,
    host: Deno.hostname(),
    worker: (await specWorker(dir)) ?? o.worker ?? prev?.worker ??
      Deno.hostname(),
    state,
    vmmState,
    pid: ps.pid ?? null,
    supervisor: ps.ref ? { kind: h.kind, ref: ps.ref } : h,
    autostart: ps.autostart,
    nested: cfg?.nested === true,
    vcpus: cfg?.vcpus ?? o.vcpus,
    memoryMb: cfg?.memoryMb ?? o.memoryMb,
    vmDir: dir,
    apiSocket: `${dir}/api.sock`,
    // The command the VM launches with (launch.json; run.sh before nox-host) says if it has nox-agent's vsock.
    vsockSocket: ((await readText(`${dir}/launch.json`)) ??
        (await readText(`${dir}/run.sh`)))?.includes("--vsock")
      ? `${dir}/vsock.sock`
      : null,
    consoleLog: `${dir}/console.log`,
    disks: cfg?.disks ?? [],
    rootDisk: await fileUsage(cfg?.disks?.find((d) => !d.readonly)?.path),
    volumes: cfg?.volumes ?? [],
    nics,
    ip: nics.find((n) => n.ip)?.ip ?? null,
    configHash,
    launchedConfigHash,
    restartRequired: state === "running" && launchedConfigHash !== null &&
      launchedConfigHash !== configHash,
    // Configs written before versions were recorded ran the default build.
    chVersion: cfg
      ? (cfg.chVersion === undefined ? DEFAULT_CH_VERSION : cfg.chVersion)
      : null,
    firmwareTag: cfg
      ? (cfg.firmwareTag === undefined ? DEFAULT_FW_TAG : cfg.firmwareTag)
      : null,
    consoleKey: await readConsolePub(dir),
    lastError,
    syncedAt: new Date().toISOString(),
  };
}
