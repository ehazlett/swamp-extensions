/**
 * The contract every durable volume type follows: `@ehazlett/volume/<provider>`
 * (strata first; local and others later). One behavior per volume. Each type
 * has the same methods and writes the same `volume` data, so callers and the
 * workflows treat every provider alike and only check its capabilities.
 *
 * Methods (arguments are the provider's own where noted):
 * - `create`: make the volume at `sizeGb` (no host is involved yet).
 * - `resize`: grow to `sizeGb`; never shrinks.
 * - `attach`: make it a block device on `host` (a swamp worker) and record the
 *   device path; it doesn't touch any VM (cloud-hypervisor's attachVolume does).
 *   On a volume placed on another host it moves it there (moveBetweenHosts).
 * - `bind`, `unbind`: record the VM using it, or that none does (after
 *   cloud-hypervisor's attachVolume / detachVolume). The device stays placed
 *   on its host, so a reattach there is quick.
 * - `stop`: stop the device while its VM is stopped; `attach` starts it again.
 * - `renameVm`: record that its VM was renamed.
 * - `snapshot`, `clone`, `deleteSnapshot`: if the provider has snapshots.
 * - `delete`: remove it and its data. Refused while attached.
 * - `sync`: refresh the data from the provider (written on change).
 *
 * @module
 */
import { z } from "npm:zod@4";

export const VolumeState = z.enum([
  "creating", // being made
  "available", // not attached to any VM (it may still be placed on a host)
  "attaching",
  "attached", // a block device on `host`, given to `vm`
  "detaching",
  "moving",
  "deleting",
  "error",
]);

export const ProviderCapabilitiesSchema = z.object({
  moveBetweenHosts: z.boolean(),
  snapshots: z.boolean(),
  clone: z.boolean(),
  liveGrow: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

/** The `volume` data every provider writes. */
export const DurableVolumeSchema = z.object({
  name: z.string(),
  provider: z.string().describe("strata, local, …"),
  /** The provider's id for it (a Strata console volume cvl_…). */
  providerId: z.string().nullable(),
  sizeBytes: z.number(),
  state: VolumeState,
  /** The worker it is placed on (null: on none). */
  host: z.string().nullable(),
  /** Its block device there, while the provider has it running. */
  device: z.string().nullable(),
  /** The VM using it (null: none). */
  vm: z.string().nullable(),
  /** virtio serial the guest sees: /dev/disk/by-id/virtio-<serial>. */
  serial: z.string(),
  capabilities: ProviderCapabilitiesSchema,
  /** Provider-specific detail (e.g. Strata's source, class, extent size). */
  details: z.record(z.string(), z.unknown()),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  syncedAt: z.string(),
});
export type DurableVolume = z.infer<typeof DurableVolumeSchema>;

/**
 * The guest's serial for a volume (virtio allows 20 characters): `nv-<name>`,
 * or for a longer name its first 10 characters and a hash of the whole, so
 * two long names never share one.
 */
export function volumeSerial(name: string): string {
  const s = `nv-${name}`;
  if (s.length <= 20) return s;
  let h = 0x811c9dc5;
  for (const c of new TextEncoder().encode(name)) {
    h = Math.imul(h ^ c, 0x01000193) >>> 0;
  }
  return `nv-${name.slice(0, 10)}-${
    h.toString(16).padStart(8, "0").slice(0, 6)
  }`;
}
