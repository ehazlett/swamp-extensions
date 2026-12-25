/**
 * Choosing the simulator a run makes for itself.
 *
 * @module
 */
import { refuse } from "./args.ts";
import { bin, runJson, type Tools } from "./tools.ts";

type DeviceType = {
  identifier?: string;
  name?: string;
  productFamily?: string;
};
export type Runtime = {
  identifier?: string;
  version?: string;
  isAvailable?: boolean;
  platform?: string;
  supportedDeviceTypes?: DeviceType[];
};

/** Orders 18.2 before 26.0 before 26.10. */
export function byVersion(a: string, b: string): number {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** iPhone 17 over 16, and the plain model over a Pro or Plus of its number. */
function rank(name: string): number {
  const m = /^iPhone (\d+)(.*)$/.exec(name);
  return m ? Number(m[1]) * 2 + (m[2] === "" ? 1 : 0) : -1;
}

/** The runtime and device type asked for, or the newest of each. */
export function choose(
  runtimes: Runtime[],
  want: { os: string; device: string },
): { runtime: string; os: string; deviceType: string; device: string } {
  const ios = runtimes.filter((r) =>
    r.isAvailable !== false && r.identifier && r.version &&
    (r.platform === "iOS" || r.identifier.includes(".iOS-"))
  ).sort((a, b) => byVersion(a.version!, b.version!));
  if (ios.length === 0) refuse("this Xcode has no iOS simulator runtime");
  const rt = want.os
    ? ios.findLast((r) =>
      r.version === want.os || r.version!.startsWith(want.os + ".")
    )
    : ios.at(-1);
  if (!rt) {
    refuse(
      `no iOS ${want.os} simulator runtime: this Mac has ${
        ios.map((r) => r.version).join(", ")
      }`,
    );
  }
  const types = (rt.supportedDeviceTypes ?? []).filter((d) =>
    d.identifier && d.name
  );
  const dt = want.device
    ? types.find((d) => d.name === want.device)
    : types.filter((d) => d.name!.startsWith("iPhone"))
      .sort((a, b) => rank(a.name!) - rank(b.name!)).at(-1);
  if (!dt) {
    refuse(`iOS ${rt.version} has no ${want.device || "iPhone"} simulator`);
  }
  return {
    runtime: rt.identifier!,
    os: rt.version!,
    deviceType: dt.identifier!,
    device: dt.name!,
  };
}

export async function pickSimulator(
  want: { os: string; device: string },
  t: Tools,
): Promise<ReturnType<typeof choose>> {
  const got = await runJson<{ runtimes?: Runtime[] }>(
    "simctl list",
    bin.xcrun,
    ["simctl", "list", "runtimes", "-j"],
    t,
  );
  return choose(got.runtimes ?? [], want);
}
