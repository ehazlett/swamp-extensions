import { z } from "npm:zod@4";
import { Channel, maxPiece } from "./remote.ts";
import {
  bytes,
  check,
  digest,
  Foreign,
  hash,
  type Journal,
  type Layout,
  measureBehavior,
  release,
  type Settings,
  smokeWorkflow,
  unit,
} from "./state.ts";

/**
 * The member's systemd unit. Token auth and TLS on loopback, local
 * execution. `user:serve-admin` is the serve's admin principal: no token is
 * ever minted for it, so nothing reaches admin rights through the API. The
 * grants and the probe's token are made with local commands, before start.
 */
export const service = ({ root, owner }: Layout) =>
  `[Unit]
Description=Swamp serve
After=network-online.target
Wants=network-online.target
[Service]
User=${owner}
Group=${owner}
UMask=0077
WorkingDirectory=${root}/repo
Environment=HOME=${root}
Environment=SWAMP_HOME=${root}/home
Environment=SWAMP_CONFIG_DIR=${root}/config
Environment=TMPDIR=${root}/tmp
Environment=SWAMP_NO_TELEMETRY=1
Environment=SWAMP_API_KEY_FILE=${root}/club
EnvironmentFile=${root}/signin
ExecStart=${root}/swamp serve --repo-dir ${root}/repo --host 127.0.0.1 --port 9443 --auth-mode token --admins user:serve-admin --cert-file ${root}/cert --key-file ${root}/key --ca-cert ${root}/ca --no-schedule
NoNewPrivileges=yes
StandardOutput=null
StandardError=null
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
const snapshot = z.object({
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
      : g.binary === (cfg.synthetic ?? release).binary &&
        g.version === release.version,
  );
  check(g.workflow === null || g.workflow === cfg.workflowHash);
  check(g.behavior === null || g.behavior === cfg.behaviorHash);
  check(
    g.service === null ||
      g.service === await digest(bytes(service(cfg.layout))),
  );
  return g;
}
export function clean(g: Guest) {
  return !g.repo && !g.running && !g.token && !g.binary && !g.service &&
    !g.workflow && !g.behavior &&
    g.client === "absent" && !g.configuredHub && g.link === "unjoined";
}
export function installed(g: Guest) {
  check(g.scope && g.binary && g.repo && g.workflow && g.behavior && g.service);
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
async function binary(c: Channel, cfg: Settings, sources: Sources) {
  const pin = cfg.synthetic ?? release;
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
  z.literal("swamp " + release.version).parse(
    await c.exec("version", c.path("swamp.new"), "--version"),
  );
  await c.apply("activate", pin.binary);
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
  })),
});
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
  const before = await read();
  check(
    grants.every((g) => before.grants.includes(g)) &&
      before.grants.length === grants.length,
  );
  if (before.client === "absent") {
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
      c.config.workflowHash,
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
    if (!g.binary) await binary(c, c.config, sources);
    for (const name of files) {
      const secret = (await sources.secret(name)).slice();
      try {
        check(secret.length > 0 && secret.length <= 65536);
        if (name === "signin") {
          const value = new TextDecoder("utf-8", { fatal: true }).decode(
            secret,
          );
          check(/^[A-Za-z0-9._~+/=-]+$/.test(value));
          const line = bytes("SWAMP_SIGNIN_TOKEN=" + value + "\n");
          try {
            await c.putSecret(name, line);
          } finally {
            line.fill(0);
          }
        } else await c.putSecret(name, secret);
      } finally {
        secret.fill(0);
      }
    }
    if (!g.repo) {
      await c.apply("repo", "swamp", "repo", "init", c.path("repo"));
    }
    for (
      const [name, data, pin] of [
        ["behavior", behavior, c.config.behaviorHash],
        ["workflow", workflow, c.config.workflowHash],
      ] as const
    ) {
      if (g[name] === null) {
        await c.put(name, data);
        await c.apply("install", name, pin);
      }
    }
    if (!g.service) {
      const text = bytes(service(c.config.layout));
      await c.put("unit", text);
      await c.apply("configure", "version: 2", unit, await digest(text));
    }
  }
  const actual = await observe(c);
  installed(actual);
  for (const name of files) await c.inspectFile(name);
  await access(c, j);
}
