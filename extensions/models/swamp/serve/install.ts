import { z } from "npm:zod@4";
import { Channel, maxPiece } from "./remote.ts";
import {
  type Build,
  bytes,
  check,
  digest,
  Foreign,
  hash,
  type Journal,
  type Layout,
  measureBehavior,
  pinOf,
  type PublicAccess,
  type Settings,
  smokeHash,
  smokeWorkflow,
  unit,
} from "./state.ts";

/** How the serve runs: where it listens, and whether it runs steps itself. */
export interface Execution {
  /** The worker-facing address. Loopback only when left out. */
  listen?: string;
  remoteOnly?: boolean;
  /** Behind a public address, with Swamp Club sign-in. */
  public?: PublicAccess;
  /** Runs its workflows' schedules. */
  schedules?: boolean;
  /** Keeps an audit log, for its dashboard's Activity page. */
  activity?: boolean;
}
/** The serve's listener and execution flags. */
function flags({ listen, remoteOnly, public: open }: Execution) {
  const hosts = [listen, open?.hostname].filter((h) => h !== undefined);
  return "--host " + (listen ? "0.0.0.0" : "127.0.0.1") +
    (hosts.length ? " --trusted-hosts " + hosts.join(",") : "") +
    " --port 9443 " + (open
      // The admins are people here; serve-admin has a grant (publish.ts).
      ? "--auth-mode oauth --admins " + open.admins.join(",") +
        " --allowed-users " + open.admins.join(",") +
        (open.collectives.length
          ? " --allowed-collectives " + open.collectives.join(",")
          : "") +
        " --trust-proxy --dashboard"
      : "--auth-mode token --admins user:serve-admin") +
    (remoteOnly ? " --remote-only" : "");
}
/**
 * The key as a login of the account's, for a unit: systemd takes \\\\ for a
 * backslash, $$ for a dollar and %% for a percent sign.
 */
const login = (root: string) =>
  String
    .raw`ExecStartPre=/bin/sh -c 'k=$$(cat ${root}/club) || exit 1; case $$k in *[!A-Za-z0-9._~+/=-]*|"") exit 1 ;; esac; printf "{\\"serverUrl\\":\\"https://swamp-club.com\\",\\"apiKey\\":\\"%%s\\",\\"apiKeyId\\":\\"\\",\\"username\\":\\"\\"}" "$$k" > ${root}/config/auth.json'
ExecStopPost=/bin/rm -f ${root}/config/auth.json
`;
/**
 * The member's systemd unit. Token auth and TLS, local execution on
 * loopback; with `listen`, on every address for the workers, and with
 * `remoteOnly`, steps only on workers. `user:serve-admin` is the serve's
 * admin principal: no token is ever minted for it, so nothing reaches admin
 * rights through the API. The grants and the probe's token are made with
 * local commands, before start. With neither setting the unit is the one
 * 2026.12.19.1 wrote, byte for byte. With `public`, people sign in with Swamp
 * Club, and the serve logs to the journal: its first start asks there for the
 * approval it needs. `asLogin`: the public unit of 2026.12.30.1 alone, which
 * gave swamp the key as a login: swamp reads the scopes of a collective's key
 * only when the key is set, so that serve refused to start. The member's
 * helper reads `schedules` and `activity` off the unit, into serve.yaml.
 */
export const service = (
  { root, owner }: Layout,
  e: Execution = {},
  asLogin = false,
) =>
  `[Unit]
Description=Swamp serve
After=network-online.target
Wants=network-online.target
[Service]
${e.activity ? "# Activity: recorded\n" : ""}User=${owner}
Group=${owner}
UMask=0077
WorkingDirectory=${root}/repo
Environment=HOME=${root}
Environment=SWAMP_HOME=${root}/home
Environment=SWAMP_CONFIG_DIR=${root}/config
Environment=TMPDIR=${root}/tmp
Environment=SWAMP_NO_TELEMETRY=1
${
    asLogin
      ? ""
      : `Environment=SWAMP_API_KEY_FILE=${root}/club\n`
  }EnvironmentFile=${root}/signin
${
    asLogin
      ? login(root)
      : ""
  }ExecStart=${root}/swamp serve --repo-dir ${root}/repo ${
    flags(e)
  } --cert-file ${root}/cert --key-file ${root}/key --ca-cert ${root}/ca${
    e.schedules ? "" : " --no-schedule"
  }
NoNewPrivileges=yes
StandardOutput=${e.public ? "journal" : "null"}
StandardError=${e.public ? "journal" : "null"}
[Install]
WantedBy=multi-user.target
`;
export const files = ["club", "signin", "key", "cert", "ca"] as const;
export interface Sources {
  archive(): Promise<Uint8Array>;
  behavior(): Promise<Uint8Array>;
  workflow(): Promise<Uint8Array>;
  secret(name: typeof files[number]): Promise<Uint8Array>;
  /**
   * The live setting: the join token, read from the Hub's vault key at
   * delivery. The simulation's Hub hands it over itself.
   */
  join?(): Promise<Uint8Array>;
}
/** How many workflows and definitions in the repo are its users' own. */
export const userContent = z.strictObject({
  workflows: z.int().min(0),
  definitions: z.int().min(0),
});
export type UserContent = z.infer<typeof userContent>;
/** What the helper's `inspect` says, not yet held to anything. */
export const snapshot = z.object({
  arch: z.literal("x86_64"),
  os: z.literal("linux"),
  scope: hash.nullable(),
  binary: hash.nullable(),
  version: z.string().nullable(),
  repo: z.boolean(),
  workflow: hash.nullable(),
  behavior: hash.nullable(),
  service: hash.nullable(),
  client: z.enum(["absent", "minted", "installed"]),
  token: z.boolean(),
  configuredHub: z.string().nullable(),
  running: z.boolean(),
  link: z.enum(["unjoined", "joining", "joined", "refused", "mismatched"]),
  /** The worker-facing address the installed unit names. */
  listen: z.ipv4().nullable(),
  /** The serve's admin token file is there. */
  admin: z.boolean(),
  /**
   * A user's file in the repo that takes the name, ID or type of one of the
   * serve's own, so swamp may run it in place of that one. Relative to the
   * repo. A helper from before 2026.12.23.3 says neither this nor `userContent`.
   */
  shadow: z.string().regex(/^[A-Za-z0-9@\/._?-]{1,160}$/).nullable()
    .default(null),
  /** The users' own content in the repo: counted, held to nothing. */
  userContent: userContent.default({ workflows: 0, definitions: 0 }),
});
export type Guest = z.infer<typeof snapshot>;
export async function observe(c: Channel) {
  const g = snapshot.parse(await c.exec("inspect"));
  const cfg = c.config;
  // Before anything else is believed or written: whose installation is it.
  if (g.scope !== null && g.scope !== c.scope) throw new Foreign();
  check(g.link !== "refused" && g.link !== "mismatched");
  check(g.configuredHub === null || g.configuredHub === cfg.hub);
  check(
    g.binary === null
      ? g.version === null
      : g.binary === pinOf(cfg).binary && g.version === pinOf(cfg).version,
  );
  // The local smoke or the placed one: they switch in place.
  check(
    g.workflow === null || g.workflow === cfg.workflowHash ||
      g.workflow === cfg.smoke?.workflowHash,
  );
  check(g.behavior === null || g.behavior === cfg.behaviorHash);
  // One of the units this package writes for the layout: loopback or the
  // configured listener, local or remote-only. Which one is checked later.
  check(
    g.service === null ||
      (await units(cfg, g.listen)).includes(g.service),
  );
  return g;
}
/** The execution the settings ask for. */
export const execution = (cfg: Settings): Execution => ({
  listen: cfg.listen,
  remoteOnly: cfg.remoteOnly === true,
  public: cfg.public,
  schedules: cfg.schedules === true,
  activity: cfg.activity === true,
});
/** The unit's digest for the settings. */
export const wanted = async (cfg: Settings) =>
  await digest(bytes(service(cfg.layout, execution(cfg))));
/**
 * Every unit an in-place change can start from, by digest: loopback, the
 * configured listener, or the one the installed unit names.
 */
export async function units(cfg: Settings, installed: string | null) {
  const found: string[] = [];
  for (const listen of [undefined, cfg.listen, installed ?? undefined]) {
    for (const remoteOnly of [false, true]) {
      for (const open of [undefined, cfg.public, ...cfg.publicBefore ?? []]) {
        const e = { listen, remoteOnly, public: open };
        for (const schedules of [false, true]) {
          for (const activity of [false, true]) {
            found.push(
              await digest(
                bytes(service(cfg.layout, { ...e, schedules, activity })),
              ),
            );
          }
        }
        if (open) {
          found.push(await digest(bytes(service(cfg.layout, e, true))));
        }
      }
    }
  }
  return found;
}
export function clean(g: Guest) {
  return !g.repo && !g.running && !g.token && !g.binary && !g.service &&
    !g.workflow && !g.behavior &&
    g.client === "absent" && !g.configuredHub && g.link === "unjoined";
}
export function installed(g: Guest) {
  check(g.scope && g.binary && g.repo && g.workflow && g.behavior && g.service);
  // The serve's own files are whole, and are the ones swamp runs.
  check(g.shadow === null);
}

export function pieces(archive: Uint8Array) {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < archive.length; i += maxPiece) {
    parts.push(archive.subarray(i, i + maxPiece));
  }
  return parts;
}

async function payload(
  source: () => Promise<Uint8Array>,
  expected: string,
  limit: number,
) {
  const data = (await source()).slice();
  check(
    data.length > 0 && data.length <= limit && await digest(data) === expected,
  );
  return data;
}
/** The serve's own secret files, from the Hub's vaults as they are now. */
export async function deliverFiles(
  c: Channel,
  sources: Sources,
  names: readonly typeof files[number][],
  /** Beside the ones in place: what their names end with. */
  suffix = "",
) {
  for (const name of names) {
    const secret = (await sources.secret(name)).slice();
    try {
      check(secret.length > 0 && secret.length <= 65536);
      if (name === "signin") {
        const value = new TextDecoder("utf-8", { fatal: true }).decode(secret);
        check(/^[A-Za-z0-9._~+/=-]+$/.test(value));
        const line = bytes("SWAMP_SIGNIN_TOKEN=" + value + "\n");
        try {
          await c.putSecret(name + suffix, line);
        } finally {
          line.fill(0);
        }
      } else await c.putSecret(name + suffix, secret);
    } finally {
      secret.fill(0);
    }
  }
}
/** The pinned build's binary, checked and put in place. */
export async function binary(c: Channel, cfg: Settings, sources: Sources) {
  await staged(c, pinOf(cfg), sources);
  await c.apply("activate", pinOf(cfg).binary);
}
/** One build's binary, checked, beside the one in place (`swamp.new`). */
export async function staged(
  c: Channel,
  pin: Build,
  sources: Pick<Sources, "archive">,
) {
  const archive = await payload(
    () => sources.archive(),
    pin.archive,
    pin.archiveSize,
  );
  check(archive.length === pin.archiveSize);
  const parts = pieces(archive);
  for (const [i, part] of parts.entries()) await c.put("release." + i, part);
  // Concatenate in index order into private staging. Never execute before both digests match.
  const assembled = await c.exec(
    "assemble",
    ...parts.map((_, i) => c.path("release." + i)),
  );
  z.object({ size: z.literal(pin.archiveSize), sha256: z.literal(pin.archive) })
    .parse(assembled);
  const extracted = await c.exec(
    "extract",
    "tar",
    "-xOzf",
    c.path("release.tar.gz"),
    "swamp",
  );
  z.object({ size: z.literal(pin.binarySize), sha256: z.literal(pin.binary) })
    .parse(extracted);
  z.literal("swamp " + pin.version).parse(
    await c.exec("version", c.path("swamp.new"), "--version"),
  );
}

export const principal = "user:serve-probe";
export const client = "serve-probe";
export const grants = [
  "read access:swamp/federation",
  "run,read workflow:" + smokeWorkflow,
  "run behavior:" + measureBehavior,
  // A run's history carries the proof's attributes only for a reader of them.
  "read data:" + measureBehavior,
];
/**
 * What the helper's `access` reports: swamp's own grant and token listings
 * (no token is in either) and whether the client file is there.
 */
const listing = z.object({
  scope: hash.nullable(),
  installed: z.boolean(),
  grants: z.array(z.object({
    subject: z.object({ kind: z.string(), name: z.string() }),
    effect: z.string(),
    actions: z.array(z.string()),
    resource: z.object({ kind: z.string(), pattern: z.string() }),
    state: z.string(),
  })),
  tokens: z.array(z.object({
    name: z.string(),
    principalId: z.string(),
    effectiveState: z.string(),
    expiresAt: z.string().optional(),
  })),
});
/** When the tokens of the serve's own principals end, by its listing. */
export function tokenEnds(value: unknown) {
  const { tokens } = listing.parse(value);
  const end = (name: string) => {
    const at = Date.parse(tokens.find((t) => t.name === name)?.expiresAt ?? "");
    return Number.isNaN(at) ? null : new Date(at).toISOString();
  };
  return { probe: end(client), admin: end("serve-admin") };
}
export function inventory(value: unknown) {
  const l = listing.parse(value);
  const token = l.tokens.filter((t) => t.name === client);
  check(token.length <= 1);
  return {
    grants: l.grants.filter((g) =>
      g.subject.kind + ":" + g.subject.name === principal &&
      g.effect === "allow" && g.state === "active"
    ).map((g) => {
      // swamp keeps a behavior grant under its older name, `model`, and the
      // actions in its own order.
      const kind = g.resource.kind === "model" ? "behavior" : g.resource.kind;
      const on = kind + ":" + g.resource.pattern;
      const actions = [...g.actions].sort().join(",");
      return grants.find((x) => {
        const [a, o] = x.split(" ");
        return o === on && a.split(",").sort().join(",") === actions;
      }) ?? g.actions.join(",") + " " + on;
    }),
    client: l.installed
      ? "installed" as const
      : token.length
      ? "minted" as const
      : "absent" as const,
    principal: token[0]?.principalId ?? null,
    valid: token[0]?.effectiveState === "active",
    scope: l.scope,
  };
}
async function access(c: Channel, j: Journal) {
  const read = async () => inventory(await c.exec("access", client));
  const current = await read();
  check(current.grants.every((g) => grants.includes(g)));
  if (j.state.phase === "installing") {
    check(current.client === "absent");
    for (const grant of grants) {
      if (current.grants.includes(grant)) continue;
      const [allow, on] = grant.split(" ");
      await c.apply(
        "grant",
        "swamp",
        "access",
        "grant",
        "create",
        "--subject",
        principal,
        "--allow",
        allow,
        "--on",
        on,
      );
    }
    await j.advance({ phase: "client" });
  }
  // The grants are held to the list once, after the last change.
  if (current.client === "absent") {
    check(j.state.phase === "client");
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
  const found = await read();
  check(
    grants.every((g) => found.grants.includes(g)) &&
      found.grants.length === grants.length,
  );
  check(
    found.valid && found.principal === principal && found.scope === c.scope &&
      found.client !== "absent",
  );
  if (found.client === "minted") {
    check(j.state.phase === "client");
    // The helper captures reveal on the member and installs the file there.
    // The token never crosses SSH, so it is in no command output.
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
  await c.inspectFile("access");
}

export async function install(
  c: Channel,
  j: Journal,
  g: Guest,
  sources: Sources,
  say: (what: string) => void = () => {},
) {
  if (j.state.phase === "empty") {
    check(clean(g) && g.scope === null);
    await j.advance({ phase: "installing" });
  }
  if (j.state.phase === "installing") {
    check(
      !g.running && !g.token && !g.configuredHub && g.link === "unjoined" &&
        g.client === "absent",
    );
    const workflow = await payload(
      () => sources.workflow(),
      smokeHash(c.config),
      maxPiece,
    );
    const behavior = await payload(
      () => sources.behavior(),
      c.config.behaviorHash,
      maxPiece,
    );
    if (!g.scope) {
      check(clean(g));
      await c.apply("prepare", c.config.layout.owner, "0700");
    }
    if (!g.binary) {
      say("Installing swamp on the serve's machine");
      await binary(c, c.config, sources);
    }
    say("Copying the serve's credentials to it");
    await deliverFiles(c, sources, files);
    if (!g.repo) {
      say("Making the serve's repository");
      await c.apply("repo", "swamp", "repo", "init", c.path("repo"));
    }
    for (
      const [name, data, pin] of [
        ["behavior", behavior, c.config.behaviorHash],
        ["workflow", workflow, smokeHash(c.config)],
      ] as const
    ) {
      if (g[name] === null) {
        await c.put(name, data);
        await c.apply("install", name, pin);
      }
    }
    if (!g.service) {
      const text = bytes(service(c.config.layout, execution(c.config)));
      await c.put("unit", text);
      await c.apply("configure", "version: 2", unit, await digest(text));
    }
  }
  const actual = await observe(c);
  installed(actual);
  for (const name of files) await c.inspectFile(name);
  say("Setting who may use the serve");
  await access(c, j);
}

/**
 * An installed member whose smoke or unit is not the one the settings ask
 * for: switched in place. The new smoke goes into the repo, the new unit in
 * place, and a running serve restarts with both. A second run finds both
 * and changes nothing.
 */
export async function reconfigure(
  c: Channel,
  g: Guest,
  sources: Sources,
): Promise<Guest> {
  installed(g);
  const pin = smokeHash(c.config);
  const unitHash = await wanted(c.config);
  // Workers need the serve's admin token on the member: their enrollment
  // tokens are made through the serve. Made once, while the serve is
  // stopped (a local mint needs the datastore); the start comes after.
  const admin = !!c.config.listen && !g.admin;
  if (g.workflow === pin && g.service === unitHash && !admin) return g;
  // A new unit (a listener added or changed) starts with the TLS files as
  // they are now, so a certificate that names the address goes with it.
  await deliverFiles(
    c,
    sources,
    g.service === unitHash ? [] : ["key", "cert", "ca"],
  );
  if (admin) {
    if (g.running) await c.apply("stop", "systemctl", "stop", unit);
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
    await c.inspectFile("admin");
  }
  if (g.workflow !== pin) {
    const workflow = await payload(() => sources.workflow(), pin, maxPiece);
    await c.put("workflow", workflow);
    await c.apply("install", "workflow", pin);
  }
  const text = bytes(service(c.config.layout, execution(c.config)));
  await c.put("unit", text);
  await c.apply("reconfigure", unit, unitHash);
  const after = await observe(c);
  check(
    after.workflow === pin && after.service === unitHash &&
      (!c.config.listen || after.admin),
  );
  return after;
}
