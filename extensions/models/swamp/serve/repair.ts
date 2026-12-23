/**
 * An installed member that is not as `bootstrap` left it: looked at, and put
 * right.
 *
 * - `lookAtMember` reads. Unlike `bootstrap`'s own checks, which stop at the
 *   first thing that is wrong, it says everything that is.
 * - `mendMember` stops the serve and puts its files back: the pinned binary,
 *   the secret files, the smoke payloads, the unit, the probe's client file.
 *   It never makes a repo or joins the Hub: a member that lost those lost its
 *   state, and only a restore brings that back. `bootstrap` comes after it: it
 *   starts the serve and verifies it.
 */
import { X509Certificate } from "node:crypto";
import { z } from "npm:zod@4";
import { DeliveryError } from "./deliver.ts";
import {
  Federation,
  hubTransport,
  memberFlags,
  Waiting,
} from "./federation.ts";
import {
  binary,
  client,
  deliverFiles,
  execution,
  files,
  type Guest,
  principal,
  service,
  snapshot,
  type Sources,
  tokenEnds,
  units,
  type UserContent,
  wanted,
} from "./install.ts";
import { helperPayload } from "./member_helper.ts";
import { previousHelperDigests } from "./member_helper_previous.ts";
import { type Channel, maxPiece } from "./remote.ts";
import { channel, type Runtime, validate } from "./runtime.ts";
import {
  bytes,
  check,
  digest,
  Foreign,
  locked,
  pinOf,
  scopeOf,
  type Settings,
  smokeHash,
  unit,
} from "./state.ts";

/** What an installed member is made of, that `mendMember` can put back. */
export type Part =
  | "helper"
  | "binary"
  | "secret files"
  | "smoke"
  | "unit"
  | "admin token"
  | "client";
export interface MemberLook {
  /**
   * `answers`: the helper did. `no-ssh`: the machine takes no login.
   * `foreign`: the machine carries an installation of another scope.
   */
  reach: "answers" | "no-ssh" | "foreign";
  running: boolean;
  /** Parts that are gone, or not the ones the settings ask for. */
  broken: Part[];
  /** What no reinstall brings back: the repo, the Hub link, the unit file. */
  lost: ("repo" | "Hub link" | "unit file" | "installation")[];
  /**
   * Secret files that are there and are not the service account's alone:
   * another owner, another mode, a link. Nothing here writes over one.
   */
  exposed: string[];
  /**
   * A user's file in the repo that takes the name, ID or type of the smoke's:
   * swamp may run it in place of the serve's own. Nothing here removes it.
   */
  shadow: string | null;
  /** The users' own workflows and definitions in the repo: no damage. */
  userContent: UserContent;
  /**
   * The unit or the smoke is another one of this package's: the settings
   * changed since the last bootstrap, which is no damage.
   */
  staged: boolean;
  /**
   * What the running serve says of itself: `ready`; `joining`: ready, and not
   * checked in; `failed`: it does not answer as it should. Null when it was
   * not asked.
   */
  serve: "ready" | "joining" | "failed" | null;
  instanceId: string | null;
  /**
   * When the probe's and the admin's token end; null for one that is not
   * there, or when the member does not say.
   */
  tokens: { probe: string | null; admin: string | null };
}

/** The parts of an installation that differ from the settings. */
async function brokenParts(c: Channel, g: Guest) {
  const cfg = c.config;
  const pin = pinOf(cfg);
  const parts: Part[] = [];
  if (g.binary !== pin.binary || g.version !== pin.version) {
    parts.push("binary");
  }
  // The helper answers for each file that is there; a missing one fails.
  const exposed: string[] = [];
  let missing = false;
  for (
    const name of [
      ...files,
      ...g.admin ? ["admin"] : [],
      ...g.client === "installed" ? ["access"] : [],
    ]
  ) {
    const there = await c.exec("stat", c.path(name)).then(
      () => true,
      () => false,
    );
    if (!there) missing = true;
    else if (await c.inspectFile(name).then(() => false, () => true)) {
      exposed.push(name);
    }
  }
  if (missing) parts.push("secret files");
  const smokes = [cfg.workflowHash, cfg.smoke?.workflowHash];
  const known = g.workflow !== null && smokes.includes(g.workflow);
  if (!known || g.behavior !== cfg.behaviorHash) parts.push("smoke");
  // The unit file has a finding of its own when it is gone.
  const ours = g.service !== null &&
    (await units(cfg, g.listen)).includes(g.service);
  if (g.service !== null && !ours) parts.push("unit");
  const staged = known && g.workflow !== smokeHash(cfg) ||
    ours && g.service !== await wanted(cfg);
  if (cfg.listen && !g.admin && !staged) parts.push("admin token");
  if (g.client !== "installed") parts.push("client");
  return { parts, staged, exposed };
}

const answers = (c: Channel) =>
  c.dispatch(() => c.remote.exec(c.config.target, ["true"], 15000))
    .then(() => true, () => false);

/**
 * Look at a member that was confirmed once. Reads only. Throws when the
 * request is not the one the settings are bound to.
 */
export async function lookAtMember(
  input: unknown,
  r: Runtime,
): Promise<MemberLook> {
  const config = validate(input, r);
  const look: MemberLook = {
    reach: "no-ssh",
    running: false,
    broken: [],
    lost: [],
    staged: false,
    exposed: [],
    shadow: null,
    userContent: { workflows: 0, definitions: 0 },
    serve: null,
    instanceId: null,
    tokens: { probe: null, admin: null },
  };
  let c: Channel;
  try {
    c = await channel(r, config, await scopeOf(config));
  } catch {
    return look;
  }
  if (!await answers(c)) return look;
  let g: Guest;
  try {
    g = snapshot.parse(await c.exec("inspect"));
  } catch {
    if (!await answers(c)) return look;
    return { ...look, reach: "answers", broken: ["helper"] };
  }
  if (g.scope !== null && g.scope !== c.scope) {
    return { ...look, reach: "foreign" };
  }
  if (g.scope === null) {
    return { ...look, reach: "answers", lost: ["installation"] };
  }
  const { parts: broken, staged, exposed } = await brokenParts(c, g);
  // The machine went while it was looked at: that is no missing file.
  if ((broken.length || exposed.length) && !await answers(c)) return look;
  Object.assign(look, {
    reach: "answers",
    running: g.running,
    broken,
    exposed,
    shadow: g.shadow,
    userContent: g.userContent,
    staged,
  });
  if (!g.repo) look.lost.push("repo");
  else if (
    g.configuredHub !== config.hub ||
    // The member's swamp says so, which it cannot without these.
    g.link !== "joined" && !broken.includes("binary") &&
      !broken.includes("secret files")
  ) look.lost.push("Hub link");
  if (g.service === null && g.repo) look.lost.push("unit file");
  if (!g.running || look.lost.length || broken.includes("binary")) return look;
  look.tokens = await c.exec("access", client).then(tokenEnds)
    .catch(() => look.tokens);
  const f = new Federation(
    c,
    r.hubTransport ?? hubTransport,
    r.now ?? Date.now,
    config.simulated ? undefined : r.hubAccess,
  );
  try {
    look.instanceId = (await f.local()).instanceId;
    look.serve = "ready";
  } catch (error) {
    if (!(error instanceof Waiting) && !await answers(c)) {
      return { ...look, reach: "no-ssh" };
    }
    look.serve = error instanceof Waiting ? "joining" : "failed";
  }
  return look;
}

/**
 * Whether an installed member's serve runs and lets its own tokens in: less
 * than {@link lookAtMember}, and a few commands instead of some twenty. For a
 * caller about to ask it something only a running serve can do. Its release
 * and its link to the Hub are not looked at: that needs neither. Reads only.
 */
export async function memberUp(input: unknown, r: Runtime): Promise<boolean> {
  const config = validate(input, r);
  try {
    const c = await channel(r, config, await scopeOf(config));
    const g = snapshot.parse(await c.exec("inspect"));
    if (g.scope !== c.scope || !g.running) return false;
    z.object({ ready: z.literal(true), authenticated: z.literal(true) }).parse(
      await c.exec("probe", ...memberFlags(config.layout), "serve", "hub"),
    );
    return true;
  } catch {
    return false;
  }
}

/** Put a payload the settings pin in place, when it is not there. */
async function smoke(c: Channel, cfg: Settings, g: Guest, r: Runtime) {
  for (
    const [name, source, pin] of [
      ["behavior", r.sources.behavior, cfg.behaviorHash],
      ["workflow", r.sources.workflow, smokeHash(cfg)],
    ] as const
  ) {
    if (g[name] === pin) continue;
    const data = (await source()).slice();
    check(data.length <= maxPiece && await digest(data) === pin);
    await c.put(name, data);
    await c.apply("install", name, pin);
  }
}

/** Why a member could not be put right: what was being done, never a value. */
export class MendError extends Error {
  constructor(
    message: string,
    /** Another try finds the same. */
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

/**
 * Stop an installed member's serve and, with `reinstall`, put its files back.
 * Every part is checked before it is written, and written only when it is not
 * the one that belongs there; the secret files are delivered again as the
 * vault has them. It can be run again after it stopped anywhere.
 */
export async function mendMember(
  input: unknown,
  r: Runtime,
  { reinstall }: { reinstall: boolean },
) {
  let doing = "reaching its machine";
  try {
    const config = validate(input, r);
    await locked(r.dir, config, async (j) => {
      check(j.state.phase === "confirmed");
      const c = await channel(r, config, j.scope);
      if (!config.simulated) {
        await c.ensureHelper(
          await helperPayload(config.layout),
          await previousHelperDigests(config.layout),
        );
      }
      const read = async () => {
        const g = snapshot.parse(await c.exec("inspect"));
        if (g.scope !== c.scope) throw new Foreign();
        return g;
      };
      let g = await read();
      if (!g.repo || g.configuredHub !== config.hub || !g.service) {
        throw new MendError("its repo, Hub link or unit file is gone", true);
      }
      if (g.running) {
        doing = "stopping it";
        await c.apply("stop", "systemctl", "stop", unit);
      }
      if (!reinstall) return;
      const pin = pinOf(config);
      if (g.binary !== pin.binary || g.version !== pin.version) {
        doing = "installing the binary";
        await binary(c, config, r.sources);
      }
      doing = "delivering its secret files";
      await deliverFiles(c, r.sources, files);
      // With its binary and sign-in back, the member says how it stands.
      doing = "reading it back";
      g = await read();
      check(!g.running && g.link === "joined");
      doing = "installing the smoke";
      await smoke(c, config, g, r);
      if (config.listen && !g.admin) {
        doing = "making the admin token";
        await c.apply(
          "admin",
          "swamp",
          "access",
          "token",
          "mint",
          "serve-admin",
          "--principal",
          "user:serve-admin",
        );
      }
      if (g.service !== await wanted(config)) {
        doing = "installing the unit";
        const text = bytes(service(config.layout, execution(config)));
        await c.put("unit", text);
        await c.apply("reconfigure", unit, await digest(text));
      }
      doing = "delivering the probe's client file";
      if (g.client === "absent") {
        await c.apply(
          "mint",
          "swamp",
          "access",
          "token",
          "mint",
          client,
          "--principal",
          principal,
        );
      }
      if (g.client !== "installed") {
        await c.apply(
          "deliver",
          "swamp",
          "access",
          "token",
          "reveal",
          client,
          "--yes",
          "--json",
        );
      }
    });
  } catch (error) {
    if (error instanceof MendError) throw error;
    if (error instanceof Foreign) {
      throw new MendError("its machine carries another installation", true);
    }
    const source = error instanceof DeliveryError &&
      error.code === "source-failed";
    throw new MendError(
      doing + " failed" + (source ? ": the vault has no such value" : ""),
      source,
    );
  }
}

/**
 * When a certificate, or the first of several in one PEM, ends. Null for what
 * is not one. Nothing else of it leaves here.
 */
export function certificateEnd(pem: string): string | null {
  const blocks = pem.match(
    /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g,
  );
  const ends = (blocks ?? []).map((block) => {
    try {
      return Date.parse(new X509Certificate(block).validTo);
    } catch {
      return NaN;
    }
  });
  if (!ends.length || ends.some(Number.isNaN)) return null;
  return new Date(Math.min(...ends)).toISOString();
}

/**
 * When the serve's TLS certificate and its CA end, by the vault's copies: the
 * ones a reinstall delivers. Null for one that is not there or cannot be read.
 */
export async function certificateDates(secret: Sources["secret"]) {
  const end = async (name: "cert" | "ca") => {
    try {
      return certificateEnd(new TextDecoder().decode(await secret(name)));
    } catch {
      return null;
    }
  };
  return { cert: await end("cert"), ca: await end("ca") };
}
