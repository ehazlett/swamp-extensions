import { z } from "npm:zod@4";
import { sshTarget } from "../../provider/contract/contract.ts";

export const release = Object.freeze({
  version: "20261213.225510.0-sha.9320de7f",
  archiveSize: 100059537,
  archive: "c98a296ba8273dcd917e0f513c7e68a2acd94da198676df3463c6dcb265d566d",
  binarySize: 298779560,
  binary: "4e3f1f2cc7cfbbb19b0d3cfc38961a2f7361fe8404b4b47048128b3107126dc7",
});
/** One exact swamp build: its archive and the binary in it, pinned. */
export type Build = Readonly<{
  version: string;
  archiveSize: number;
  archive: string;
  binarySize: number;
  binary: string;
}>;
/**
 * Every build a serve and its workers may run, oldest first. `release` is the
 * first one: a member whose settings name no build runs it. A build is added
 * here once its archive was checked and an upgrade to it passed offline.
 */
export const builds: readonly Build[] = Object.freeze([
  release,
  Object.freeze({
    version: "20261223.042051.0-sha.880b5727",
    archiveSize: 101183104,
    archive: "974c727ed6b1fb55427f9aa31be3e88b2ca13ab10b5cd96f6434183953c560ff",
    binarySize: 303228208,
    binary: "e51876ebb136a470f433344e41a5d0ada3cc4e60a3c20974b94d054fd6f251a3",
  }),
  Object.freeze({
    version: "20270102.035353.0-sha.d14b67d8",
    archiveSize: 102202066,
    archive: "898b65f8f8ec3ca1d5d27596d7ac4209f39d41bb8e52a5ef49130d41a63128bc",
    binarySize: 307485560,
    binary: "53871ab5c7feea6e6de83ef3a62acf0534a5b8a8f6bb0bc0d60b6b759d195757",
  }),
]);
/** The newest of them: what the tests upgrade to. */
export const newest = builds[builds.length - 1];
/** The version of a known build. */
export const buildVersion = z.string().refine(
  (v) => builds.some((b) => b.version === v),
  "not a known swamp build",
);
/** A known build, by version. */
export function buildOf(version: string): Build {
  const found = builds.find((b) => b.version === version);
  if (!found) throw new Error("not a known swamp build");
  return found;
}
/** Where swamp's own artifact store has a build. */
export const buildUrl = (version: string) =>
  "https://artifacts.swamp-club.com/swamp/" + version +
  "/binary/linux/x86_64/swamp-" + version + "-binary-linux-x86_64.tar.gz";
/** Where it has the first one. */
export const releaseUrl = buildUrl(release.version);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const id = z.uuid();
export const binding = z.strictObject({
  planDigest: hash,
  providerBinding: hash,
  machineId: id,
});
export type Binding = z.infer<typeof binding>;

const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
/**
 * A member's name at the Hub. It may have a `_`, which no cluster name has: the
 * Hub keeps a behavior by the member's name, for good.
 */
export const memberName = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
/** A loopback Hub origin: the simulation and the cluster's tests. */
const origin = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
  .refine((v) => new URL(v).origin === v);
/**
 * A real Hub: an HTTPS origin, no path, no user info. Only with
 * `simulated: false`, the explicit live setting.
 */
export const liveOrigin = z.string().max(260).regex(
  /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[1-9]\d{0,4})?$/,
).refine((v) => new URL(v).origin === v);
const pins = z.strictObject({
  version: buildVersion,
  archiveSize: z.int().positive().max(
    Math.max(...builds.map((b) => b.archiveSize)),
  ),
  archive: hash,
  binarySize: z.int().positive().max(
    Math.max(...builds.map((b) => b.binarySize)),
  ),
  binary: hash,
});
const path = z.string().regex(/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/).max(200);
/**
 * Where the serve lives on the member. Generic names, used when nothing else
 * is set. The helper is the fixed program every remote command goes through.
 */
export const defaultLayout = Object.freeze({
  root: "/var/lib/swamp-serve",
  owner: "swamp",
  helper: "/usr/local/libexec/swamp-serve-helper",
});
export const layout = z.strictObject({
  root: path,
  owner: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
  helper: path,
  /** Where the systemd unit goes. `/etc/systemd/system` when not set. */
  units: path.optional(),
  /**
   * `true`: the login user is neither root nor `owner` and has passwordless
   * sudo, as a cloud image's default user does. The helper, its install and
   * every file delivery run under `sudo -n`, as root, and the helper does
   * the private directory's work as `owner`. Left out, nothing uses sudo.
   */
  sudo: z.literal(true).optional(),
});
export type Layout = z.infer<typeof layout>;
/** The login user can install this layout: root, its owner, or with sudo. */
export const loginUserFits = (user: string, l: Layout) =>
  user === "root" || user === l.owner || l.sudo === true;
/** Names on the member that do not depend on the layout. */
export const unit = "swamp-serve.service";
export const defaultUnits = "/etc/systemd/system";
/** The member serve's TLS address, as local commands reach it. */
export const memberServer = "https://localhost:9443";
export const smokeWorkflow = "@ehazlett/swamp/serve-smoke";
export const measureBehavior = "serve-measure";
/** Where the live Hub's federation behavior keeps a member's join token. */
export const hubFederation = z.strictObject({
  /** The `@ehazlett/swamp/federation` behavior on the Hub. */
  behavior: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  /** The Hub vault and key `mintToken` writes the token to. */
  vault: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/),
});
export type HubFederation = z.infer<typeof hubFederation>;
/** A worker pool, as the label `pool` names it. */
export const pool = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/);
/** A Swamp Club username or collective. */
export const clubName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
/**
 * The serve behind a public address (publish.ts): people sign in with Swamp
 * Club, and its dashboard is on.
 */
export const publicAccess = z.strictObject({
  /** The name the provider gave the address: the only Host it answers to. */
  hostname: z.string().max(253).regex(
    /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/,
  ),
  /** The load balancer: the only machine let through to it. */
  source: z.ipv4(),
  /** Swamp Club usernames with every right on this serve. */
  admins: z.array(clubName).min(1).max(16),
  /** Collectives whose people may sign in and look. */
  collectives: z.array(clubName).max(16),
});
export type PublicAccess = z.infer<typeof publicAccess>;
/**
 * The settings a member changes in place, with a restart: they are not part
 * of its scope, so a member set up without them keeps its identity when
 * they are added, changed or taken away.
 */
export const reconfigurable = [
  "remoteOnly",
  "listen",
  "smoke",
  "build",
  "public",
  "publicBefore",
  "schedules",
  "activity",
] as const;
export const settings = z.strictObject({
  /**
   * `true`: the simulation, with a loopback Hub. `false` is the live setting:
   * a real member joins a real Hub over HTTPS, from the pinned release only.
   */
  simulated: z.boolean(),
  expected: binding,
  /** The member's machine, as its provider handed it over. Never a key. */
  target: sshTarget,
  layout,
  hub: z.union([origin, liveOrigin]),
  hubName: name,
  member: memberName,
  /**
   * The smoke workflow the member was set up with. Part of its identity:
   * a later smoke goes in `smoke.workflowHash`.
   */
  workflowHash: hash,
  behaviorHash: hash,
  serviceRevision: hash, // operator revision of trust roots, grants and secret references
  synthetic: pins.optional(),
  /**
   * The build the member runs, when it is not the first one ({@link release},
   * or `synthetic`). Not part of the member's identity: an upgrade changes it
   * (upgrade.ts). Live, exactly one of {@link builds}.
   */
  build: pins.optional(),
  /**
   * `true`: the serve runs remote-only (`--remote-only`). Every step needs a
   * placement and runs on a worker; an unplaced step is refused. Needs
   * `listen`, and the placed smoke in `smoke`.
   */
  remoteOnly: z.literal(true).optional(),
  /**
   * The member's own address on the provider network, where workers reach
   * its serve. The serve then binds every address (`--host 0.0.0.0`) and
   * trusts this one as a Host (`--trusted-hosts`); loopback stays as it is.
   * The member's TLS certificate has to name it (`IP:<address>`).
   */
  listen: z.ipv4().refine((a) => a !== "0.0.0.0" && a !== "127.0.0.1")
    .optional(),
  /**
   * The placed smoke: `workflowHash`, serve-smoke-placed.yaml's digest;
   * `pool`, the worker label `pool` its step is placed by. With `pool` the
   * placed smoke is installed in place of the local one (`workflowHash`
   * above); without, the local one, and a member that has the placed one
   * switches back.
   */
  smoke: z.strictObject({
    workflowHash: hash.optional(),
    pool: pool.optional(),
  }).optional(),
  /**
   * The live setting only: the Hub's federation behavior and the vault key
   * it mints the member's join token into.
   */
  federation: hubFederation.optional(),
  /** Left out: the serve is not public, and takes tokens alone. */
  public: publicAccess.optional(),
  /** Every `public` a member may still run with, after a change. */
  publicBefore: z.array(publicAccess).max(8).optional(),
  /** `true`: the serve runs the schedules of its workflows. */
  schedules: z.literal(true).optional(),
  /**
   * `true`: the serve keeps an audit log of 30 days in its repo, which its
   * dashboard shows as Activity.
   */
  activity: z.literal(true).optional(),
  // Without sudo every file is written as the login user, so that user has
  // to own the member directory or be root.
}).refine((c) => loginUserFits(c.target.user, c.layout))
  .refine((c) =>
    c.simulated
      ? origin.safeParse(c.hub).success
      // Live: an HTTPS Hub and the pinned release, never synthetic pins.
      : liveOrigin.safeParse(c.hub).success && c.synthetic === undefined
  )
  .refine((c) =>
    c.simulated || !c.build ||
    builds.some((b) =>
      Object.entries(b).every(([key, value]) =>
        c.build![key as keyof Build] === value
      )
    )
  )
  // The live Hub is its federation behavior; the simulation has none.
  .refine((c) => c.simulated === (c.federation === undefined))
  // Remote-only: workers reach the serve, and the smoke has a placement (an
  // unplaced smoke step would be refused).
  .refine((c) => !c.remoteOnly || (c.listen && c.smoke?.pool))
  // A placed smoke is its own workflow, and needs workers, and workers the
  // listener.
  .refine((c) => !c.smoke?.pool || (c.listen && c.smoke.workflowHash));
export type Settings = z.infer<typeof settings>;
/** The build a member has to run, by its settings. */
export const pinOf = (c: Settings): Build => c.build ?? c.synthetic ?? release;

/**
 * The machine already holds a serve installation that is not this one's. It
 * is someone else's: nothing may be written there.
 */
export class Foreign extends Error {}
export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("bootstrap precondition failed");
}
export const bytes = (s: string) => new TextEncoder().encode(s);
export async function digest(data: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice()))
    .toHex();
}
export const phases = [
  "empty",
  "installing",
  "client",
  "issuing",
  "staged",
  "configured",
  "started",
  "confirmed",
] as const;
const state = z.strictObject({
  phase: z.enum(phases),
  expires: z.int().positive().optional(),
  memberId: id.optional(),
}).refine((s) =>
  (s.phase === "confirmed") === (s.memberId !== undefined) &&
  (["staged", "configured", "started", "confirmed"].includes(s.phase) ===
    (s.expires !== undefined))
);
export type State = z.infer<typeof state>;
const record = z.strictObject({
  version: z.literal(1),
  scope: hash,
  state,
  checksum: hash,
});
async function save(dir: string, scope: string, next: State) {
  const stateCopy = state.parse(next);
  const checksum = await digest(bytes(JSON.stringify([scope, stateCopy])));
  const file = dir + "/" + crypto.randomUUID() + ".tmp";
  try {
    await Deno.writeTextFile(
      file,
      JSON.stringify({ version: 1, scope, state: stateCopy, checksum }),
      { mode: 0o600, createNew: true },
    );
    using f = await Deno.open(file, { write: true });
    await f.sync();
    await Deno.rename(file, dir + "/state.json");
    using parent = await Deno.open(dir, { read: true });
    await parent.sync();
  } catch {
    await Deno.remove(file).catch(() => {});
    throw new Error("checkpoint failed");
  }
}
/**
 * The member's identity: its settings without the reconfigurable ones. A
 * member set up without them has the scope it had before they existed.
 */
export async function scopeOf(config: Settings) {
  const parsed: Record<string, unknown> = { ...settings.parse(config) };
  for (const key of reconfigurable) delete parsed[key];
  return await digest(bytes(JSON.stringify(parsed)));
}
/** The smoke workflow the member has to have: placed, or local. */
export const smokeHash = (c: Settings) =>
  c.smoke?.pool && c.smoke.workflowHash ? c.smoke.workflowHash : c.workflowHash;
/** Explicit setup once per binding. Never invoked on retry. */
export async function initializeSimulation(dir: string, config: Settings) {
  try {
    const scope = await scopeOf(config);
    await Deno.mkdir(dir, { mode: 0o700 });
    await Deno.writeTextFile(dir + "/lock", "", {
      createNew: true,
      mode: 0o600,
    });
    await save(dir, scope, { phase: "empty" });
  } catch {
    throw new Error("cannot initialize bootstrap");
  }
}
export interface Journal {
  scope: string;
  readonly state: State;
  advance(next: State): Promise<void>;
  /**
   * A new join token for a stage that is not joined yet: the same phase,
   * a later expiry. Only from `staged`, `configured` or `started`.
   */
  renew(expires: number): Promise<void>;
}
/** The journal's lock and its one record, checked but for whose it is. */
async function journalOf(dir: string) {
  const info = await Deno.lstat(dir);
  check(info.isDirectory && (info.mode! & 0o777) === 0o700);
  for (const path of ["lock", "state.json"]) {
    const stat = await Deno.lstat(dir + "/" + path);
    check(
      stat.isFile && stat.nlink === 1 && stat.uid === info.uid &&
        (stat.mode! & 0o777) === 0o600 && stat.size <= 4096,
    );
  }
  const lock = await Deno.open(dir + "/lock", { read: true });
  try {
    check(lock.tryLock(true));
    const r = record.parse(
      JSON.parse(await Deno.readTextFile(dir + "/state.json")),
    );
    check(
      r.checksum === await digest(bytes(JSON.stringify([r.scope, r.state]))),
    );
    return { r, lock };
  } catch (error) {
    lock.close();
    throw error;
  }
}
/**
 * A confirmed member's journal, bound to the machine its state is restored
 * onto: the same member, the settings with the new binding and target. A
 * journal that already is changes nothing.
 */
export async function rebind(dir: string, config: Settings, member: string) {
  const { r, lock } = await journalOf(dir);
  using _ = lock;
  check(r.state.phase === "confirmed" && r.state.memberId === member);
  const scope = await scopeOf(config);
  if (r.scope !== scope) await save(dir, scope, r.state);
}
export async function locked<T>(
  dir: string,
  config: Settings,
  run: (j: Journal) => Promise<T>,
) {
  const { r, lock } = await journalOf(dir);
  using _ = lock;
  const scope = await scopeOf(config);
  check(r.scope === scope);
  return await run({
    scope,
    get state() {
      return r.state;
    },
    async advance(next) {
      check(phases.indexOf(next.phase) === phases.indexOf(r.state.phase) + 1);
      await save(dir, scope, next);
      r.state = next;
    },
    async renew(expires) {
      check(
        ["staged", "configured", "started"].includes(r.state.phase) &&
          r.state.expires !== undefined && expires > r.state.expires,
      );
      const next = { ...r.state, expires };
      await save(dir, scope, next);
      r.state = next;
    },
  });
}
