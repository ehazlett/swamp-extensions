/**
 * Device-mapper devices for durable volumes. A VM never opens a volume's
 * block device (Strata's /dev/ublkbN) directly but `/dev/mapper/nox-<serial>`,
 * a linear mapping onto it. The mapping can be pointed somewhere else under an
 * open file: a live migration brings the VM up on the target with a stand-in
 * table and, inside the pause, maps the volume in once it has moved there
 * (the source's mapping fails I/O meanwhile, letting go of the device).
 *
 * @module
 */
import type { Runner } from "../../_lib/host/exec.ts";

export const DM_DIR = "/dev/mapper";

/** The mapping's name for a volume's serial (serials are [A-Za-z0-9_-]). */
export function dmName(serial: string): string {
  return `nox-${serial}`;
}

export function dmPath(serial: string): string {
  return `${DM_DIR}/${dmName(serial)}`;
}

async function dmsetup(runner: Runner, args: string[], allowFailure = false) {
  return await runner.run("dmsetup", args, { allowFailure });
}

/** Whether dmsetup is on this host (volumes need it). */
export async function haveDmsetup(runner: Runner): Promise<boolean> {
  return (await runner.run("dmsetup", ["version"], { allowFailure: true }))
    .code === 0;
}

export async function dmExists(runner: Runner, name: string): Promise<boolean> {
  return (await dmsetup(runner, ["info", name], true)).code === 0;
}

/** How many openers the mapping has (a VM using it is one). */
export async function dmOpenCount(
  runner: Runner,
  name: string,
): Promise<number> {
  const r = await dmsetup(runner, [
    "info",
    "-c",
    "--noheadings",
    "-o",
    "open",
    name,
  ], true);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

/** A block device's size in 512-byte sectors. */
export async function sectorsOf(runner: Runner, dev: string): Promise<number> {
  const n = Number(
    (await runner.run("blockdev", ["--getsz", dev])).stdout.trim(),
  );
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`can't read the size of ${dev}`);
  }
  return n;
}

/** Map `name` linearly onto `dev`: created, or its table replaced (and resumed) under any opener. */
export async function dmMapLinear(
  runner: Runner,
  name: string,
  dev: string,
): Promise<void> {
  const table = `0 ${await sectorsOf(runner, dev)} linear ${dev} 0`;
  if (!(await dmExists(runner, name))) {
    await dmsetup(runner, ["create", name, "--table", table]);
    return;
  }
  await dmsetup(runner, ["load", name, "--table", table]);
  await dmsetup(runner, ["resume", name]);
}

/** A stand-in of `sectors` that reads zeros: what an incoming VM opens before its volume is here. */
export async function dmCreateZero(
  runner: Runner,
  name: string,
  sectors: number,
): Promise<void> {
  await dmsetup(runner, ["create", name, "--table", `0 ${sectors} zero`]);
}

/** Remove the mapping; `force` first swaps in an error table, letting go of the device under an opener. */
export async function dmRemove(
  runner: Runner,
  name: string,
  force = false,
): Promise<void> {
  if (!(await dmExists(runner, name))) return;
  await dmsetup(runner, [
    "remove",
    ...(force ? ["--force"] : []),
    "--retry",
    name,
  ]);
}

/**
 * What a VM's unit runs before it starts: each volume's mapping, once its
 * device is on this host (after a host reboot Strata brings it back; this
 * waits for it). One already there is left alone, held or not.
 */
export function renderVolumesUp(
  vols: { serial: string; device?: string | null }[],
  waitSeconds = 300,
): string {
  const lines = vols.filter((v) => v.device).map((v) => {
    const n = dmName(v.serial);
    return [
      `dmsetup info ${n} >/dev/null 2>&1 || {`,
      `  i=0; while [ ! -b ${v.device} ]; do i=$((i+1)); [ $i -gt ${waitSeconds} ] && { echo "${v.device} isn't here after ${waitSeconds}s" >&2; exit 1; }; sleep 1; done`,
      `  dmsetup create ${n} --table "0 $(blockdev --getsz ${v.device}) linear ${v.device} 0"`,
      `}`,
    ].join("\n");
  });
  return `#!/bin/sh\n# Managed by @ehazlett/nox: the VM's durable volumes, mapped before it starts.\nset -e\n${
    lines.join("\n")
  }\n`;
}
