/**
 * Install one pinned swamp serve as a federation Hub (or a plain serve) on a
 * machine reached over SSH. Unlike `bootstrap`, there is no member helper and
 * no Hub to join: this serve is the Hub.
 *
 * Everything without a secret goes through `@swamp/ssh`: the fixed script in
 * hub_script.ts with checked arguments (`exec`), and the config files
 * (`copy`, 0600, digest-checked). The two secret files, the Swamp Club API
 * key and the OAuth client's secret, go only through serve's secret delivery
 * (deliver.ts), from vault keys read inside the method. Records hold paths,
 * digests and outcomes, never a secret.
 */
import { z } from "npm:zod@4";
import { type SshTarget, sshTarget } from "../../provider/contract/contract.ts";
import {
  type DeliverSecret,
  maxPiece,
  type Remote,
  type RemoteFile,
  sshRemote,
} from "./remote.ts";
import { sshDeliverSecret, vaultValue } from "./deliver.ts";
import { hubScript } from "./hub_script.ts";
import { claimService } from "./claim_service.ts";
import { release as pinnedRelease, releaseUrl } from "./state.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().regex(/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/).max(
  200,
);
const account = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
const unitName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const hostName = z.string().regex(
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$/,
);
const ipv4 = z.string().regex(
  /^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/,
);
const clubUser = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const port = z.int().min(1).max(65535);
const vaultRef = z.strictObject({
  vault: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/),
});

/** A swamp release: the archive's URL and the pins of archive and binary. */
export const hubRelease = z.strictObject({
  version: z.string().regex(/^[0-9]{8}\.[0-9]{6}\.[0-9]+-sha\.[0-9a-f]{8}$/),
  url: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._\/-]+$/).max(
    300,
  ),
  archiveSize: z.int().positive(),
  archive: hash,
  binarySize: z.int().positive(),
  binary: hash,
});
export type HubRelease = z.infer<typeof hubRelease>;

/** The pinned release, from swamp's own artifact store. */
export const defaultHubRelease: HubRelease = Object.freeze({
  ...pinnedRelease,
  url: releaseUrl,
});

/** Where things go on the machine. The defaults are for a real host. */
export const hubLayout = z.strictObject({
  /** The service account's private directory: repo, home, config, secrets. */
  root: absolute.default("/var/lib/swamp-hub"),
  owner: account.default("swamp-hub"),
  binary: absolute.default("/usr/local/bin/swamp"),
  unit: unitName.default("swamp-hub"),
  unitDir: absolute.default("/etc/systemd/system"),
  /** HAProxy's config for the proxy unit. */
  proxyConfig: absolute.default("/etc/haproxy/swamp-hub.cfg"),
});
export type HubLayout = z.infer<typeof hubLayout>;

/**
 * A proxy in front of the loopback serve, for a load balancer that talks
 * plain HTTP to its backends (swamp serve refuses plain HTTP off loopback).
 * It listens on one address and port and accepts only the given peers.
 */
export const hubProxy = z.strictObject({
  listen: ipv4,
  port,
  allow: z.array(ipv4).min(1).max(16),
});

/**
 * First-run claim (serve README): instead of naming admins, the Hub
 * waits for its first owner. A claim page in front of the serve asks for the
 * one-time code in `code` (made by install when the key is empty, never on
 * the Hub or in a record) and a Swamp Club sign-in; that account becomes the
 * only admin and admitted user. The page takes claims for `windowMinutes`
 * after each install while the Hub is unclaimed.
 */
export const hubClaim = z.strictObject({
  code: vaultRef,
  windowMinutes: z.int().min(5).max(1440).default(60),
  /** The claim page's loopback port. */
  port: port.default(9093),
});

export const hubSettings = z.strictObject({
  target: sshTarget,
  release: hubRelease.default(defaultHubRelease),
  layout: hubLayout.default(hubLayout.parse({})),
  serve: z.strictObject({
    /** The loopback port the serve listens on. */
    port: port.default(9091),
    federation: z.strictObject({
      role: z.enum(["hub"]),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    }).optional(),
    oauth: z.strictObject({
      provider: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+$/).default(
        "https://swamp-club.com",
      ),
      /**
       * A client registered ahead of time, whose secret is
       * `secrets.oauthClientSecret`. Without it the serve registers its own
       * at first start through Swamp Club's device sign-in, which an admin
       * approves in a browser, and keeps the client in its own vault.
       */
      clientId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
      /** Set either the admins, or `claim` to let the first owner claim it. */
      admins: z.array(clubUser).min(1).max(16).optional(),
      claim: hubClaim.optional(),
      allowedUsers: z.array(clubUser).max(64).default([]),
      allowedCollectives: z.array(clubUser).max(64).default([]),
    }),
    trustedHosts: z.array(hostName).min(1).max(16),
    /** Serve the web dashboard (and the approved apps in it) at /dashboard. */
    dashboard: z.boolean().default(false),
    /**
     * Run the schedules of the repo's workflows. Off by default: a Hub starts
     * nothing by itself until its operator says so.
     */
    schedule: z.boolean().default(false),
  }),
  /** Vault keys of the secret files. Read inside the method, never echoed. */
  // swamp-quality-ignore credentials-sensitive-field
  secrets: z.strictObject({
    /** A collective API key: name lookups, instance registration, heartbeat. */
    clubApiKey: vaultRef.optional(),
    oauthClientSecret: vaultRef.optional(),
  }).default({}),
  proxy: hubProxy.optional(),
}).refine(
  (s) =>
    (s.serve.oauth.clientId === undefined) ===
      (s.secrets.oauthClientSecret === undefined),
  { message: "oauth.clientId and secrets.oauthClientSecret go together" },
).refine(
  (s) =>
    (s.serve.oauth.admins === undefined) !==
      (s.serve.oauth.claim === undefined),
  { message: "set exactly one of oauth.admins and oauth.claim" },
).refine(
  (s) =>
    !s.serve.oauth.claim ||
    (s.proxy !== undefined &&
      s.serve.oauth.allowedUsers.length === 0 &&
      s.serve.oauth.allowedCollectives.length === 0 &&
      s.serve.oauth.claim.port !== s.serve.port),
  {
    message:
      "oauth.claim needs the proxy, no other admitted users or collectives, " +
      "and a port of its own",
  },
);
export type HubSettings = z.infer<typeof hubSettings>;
export type HubSettingsInput = z.input<typeof hubSettings>;

const yamlList = (items: string[]) =>
  "[" + items.map((i) => JSON.stringify(i)).join(", ") + "]";

/** What the claim page replaces with the claimer's name (JSON-quoted). */
export const CLAIMER = "__CLAIMER__";

/**
 * `.swamp/serve.yaml`, version 2. In claim mode the claimer is the only
 * admin and admitted user; with no claimer given, the text is the claim
 * page's template.
 */
export function serveYaml(s: HubSettings, claimer = CLAIMER) {
  const { serve } = s;
  const admins = serve.oauth.admins ?? [claimer];
  const allowedUsers = serve.oauth.claim ? [claimer] : serve.oauth.allowedUsers;
  const lines = ["version: 2"];
  if (serve.federation) {
    lines.push(
      "federation:",
      "  role: " + serve.federation.role,
      "  name: " + serve.federation.name,
    );
  }
  lines.push(
    "auth:",
    "  mode: oauth",
    "  admins: " + yamlList(admins),
    "  allowed-users: " + yamlList(allowedUsers),
    "  allowed-collectives: " + yamlList(serve.oauth.allowedCollectives),
    "  oauth-provider: " + JSON.stringify(serve.oauth.provider),
    ...(serve.oauth.clientId
      ? ["  oauth-client-id: " + JSON.stringify(serve.oauth.clientId)]
      : []),
    "dashboard: " + (serve.dashboard ? "true" : "false"),
    "schedule: " + (serve.schedule ? "true" : "false"),
    "trust-proxy: " + (s.proxy ? "true" : "false"),
    "trusted-hosts: " + yamlList(serve.trustedHosts),
    "dispatch-env-allow: []",
    "",
  );
  return lines.join("\n");
}

/** The service account's environment: paths only. */
function environment(s: HubSettings) {
  const l = s.layout;
  return [
    "HOME=" + l.root,
    "SWAMP_HOME=" + l.root + "/home",
    "SWAMP_CONFIG_DIR=" + l.root + "/config",
    ...(s.secrets.clubApiKey
      ? ["SWAMP_API_KEY_FILE=" + l.root + "/secrets/club-api-key"]
      : []),
    ...(s.secrets.oauthClientSecret
      ? [
        "SWAMP_OAUTH_CLIENT_SECRET_FILE=" + l.root +
        "/secrets/oauth-client-secret",
      ]
      : []),
  ];
}

/** Where the claim page keeps its files on the Hub. */
export function claimDir(l: HubLayout) {
  return l.root + "/claim";
}

/**
 * The serve's systemd unit. It binds loopback only. In claim mode it cannot
 * start before the claim is done.
 */
export function serveUnit(s: HubSettings) {
  const l = s.layout;
  return [
    "[Unit]",
    "Description=swamp serve (" + (s.serve.federation?.name ?? l.unit) + ")",
    "After=network-online.target",
    "Wants=network-online.target",
    ...(s.serve.oauth.claim
      ? ["ConditionPathExists=" + claimDir(l) + "/claimed.json"]
      : []),
    "",
    "[Service]",
    "User=" + l.owner,
    "Group=" + l.owner,
    "WorkingDirectory=" + l.root + "/repo",
    ...environment(s).map((e) => "Environment=" + e),
    "ExecStart=" + l.binary + " serve --repo-dir " + l.root +
    "/repo --config .swamp/serve.yaml --host 127.0.0.1 --port " + s.serve.port,
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ReadWritePaths=" + l.root,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function proxyUnitName(l: HubLayout) {
  return l.unit + "-proxy";
}

export function claimUnitName(l: HubLayout) {
  return l.unit + "-claim";
}

/** Claim mode: systemd starts the serve when the claim page finishes. */
export function servePathUnit(s: HubSettings) {
  const l = s.layout;
  return [
    "[Unit]",
    "Description=Start " + l.unit + " once the Hub is claimed",
    "",
    "[Path]",
    "PathExists=" + claimDir(l) + "/claimed.json",
    "Unit=" + l.unit + ".service",
    "",
    "[Install]",
    "WantedBy=paths.target",
    "",
  ].join("\n");
}

/**
 * The claim page's unit: the service account, loopback only. It reads the
 * journal (for the serve's sign-in code) and runs no longer than the claim.
 */
export function claimUnit(s: HubSettings) {
  const l = s.layout;
  const dir = claimDir(l);
  return [
    "[Unit]",
    "Description=First-run claim page of " + l.unit,
    "After=network-online.target",
    "Wants=network-online.target",
    "ConditionPathExists=!" + dir + "/done",
    "",
    "[Service]",
    "User=" + l.owner,
    "Group=" + l.owner,
    "SupplementaryGroups=systemd-journal",
    "WorkingDirectory=" + dir,
    "ExecStart=/usr/bin/python3 -I " + dir + "/claim.py " + dir +
    "/config.json",
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ReadWritePaths=" + l.root,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/** The claim page's settings on the Hub. Holds a digest, never the code. */
export function claimConfig(
  s: HubSettings,
  codeSha256: string,
  windowEnds: number,
  windowId: string,
) {
  const l = s.layout;
  return JSON.stringify(
    {
      root: l.root,
      binary: l.binary,
      club: s.serve.oauth.provider,
      port: s.serve.oauth.claim!.port,
      servePort: s.serve.port,
      serveUnit: l.unit,
      dashboard: s.serve.dashboard,
      windowEnds,
      windowId,
      codeSha256,
      maxAttempts: 4,
    },
    null,
    2,
  ) + "\n";
}

/** The claim code's alphabet: no 0/O, 1/I/L or U. */
export const CLAIM_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** A one-time claim code, XXXX-XXXX-XXXX-XXXX (about 78 bits). */
export function newClaimCode() {
  const out: string[] = [];
  const max = 256 - (256 % CLAIM_ALPHABET.length);
  while (out.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < max && out.length < 16) {
        out.push(CLAIM_ALPHABET[b % CLAIM_ALPHABET.length]);
      }
    }
  }
  return [0, 4, 8, 12].map((i) => out.slice(i, i + 4).join("")).join("-");
}

/** The code as the claim page compares it: its alphabet only, upper case. */
export function normalClaimCode(code: string) {
  return [...code.toUpperCase()].filter((c) => CLAIM_ALPHABET.includes(c))
    .join("");
}

/** HAProxy: one listener, only the allowed peers, to the loopback serve. */
/**
 * The page a browser gets while the dashboard is off. One line with no double
 * quote, backslash, percent sign or hash, so it sits in an HAProxy string.
 */
export function dashboardOffPage(s: HubSettings) {
  const name = s.serve.federation?.name ?? "this serve";
  const page = "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>" +
    "<meta name='viewport' content='width=device-width, initial-scale=1'>" +
    "<title>Dashboard is off</title><style>" +
    "body{font-family:system-ui,sans-serif;background:rgb(12,14,12);" +
    "color:rgb(220,230,220);display:flex;min-height:100vh;margin:0;" +
    "align-items:center;justify-content:center}" +
    "main{max-width:34rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 1rem}" +
    "p{line-height:1.5;color:rgb(170,185,170)}" +
    "code{background:rgb(30,36,30);padding:0.1rem 0.3rem;border-radius:3px}" +
    "</style></head><body><main><h1>The dashboard is off</h1>" +
    "<p>Hub <code>" + name + "</code> is managed through the swamp " +
    "dashboard, and it is not turned on here.</p><p>An operator turns it on " +
    "with <code>serve.dashboard: true</code> in this Hub&apos;s " +
    "<code>@ehazlett/swamp/serve-hub</code> settings, then runs " +
    "<code>install</code>. The swamp CLI still works with " +
    "<code>--server</code>.</p></main></body></html>";
  if (/["\\%#\n]/.test(page)) throw new Error("dashboard page: bad character");
  return page;
}

export function proxyConfig(s: HubSettings) {
  const p = s.proxy!;
  return [
    "global",
    "  user haproxy",
    "  group haproxy",
    "  log stdout format raw local0 notice",
    "",
    "defaults",
    "  mode http",
    "  log global",
    "  option dontlognull",
    "  timeout connect 5s",
    "  timeout client 60s",
    "  timeout server 60s",
    "  timeout tunnel 1h",
    "",
    "frontend swamp",
    "  bind " + p.listen + ":" + p.port,
    "  acl allowed src " + p.allow.join(" "),
    "  tcp-request connection reject if !allowed",
    // A browser opening the Hub's address, never the CLI's WebSocket or a
    // JSON client, which share the path /.
    "  acl root path /",
    "  acl page method GET",
    "  acl html req.hdr(accept) -m sub text/html",
    "  acl upgrade req.hdr(upgrade) -m found",
    ...(s.serve.oauth.claim
      ? [
        // Until the serve is ready (unclaimed, or waiting for its sign-in),
        // everything goes to the claim page.
        "  acl serve_up nbsrv(serve) gt 0",
      ]
      : []),
    ...(s.serve.dashboard
      ? [
        "  http-request redirect location /dashboard/ code 302 if root page html !upgrade" +
        (s.serve.oauth.claim ? " serve_up" : ""),
      ]
      : [
        "  acl dashboard path /dashboard",
        "  acl dashboard path_beg /dashboard/",
        "  http-request return status 503 content-type " +
        '"text/html; charset=utf-8" string "' + dashboardOffPage(s) +
        '" if root page html !upgrade' +
        (s.serve.oauth.claim ? " serve_up" : "") + " or dashboard" +
        (s.serve.oauth.claim ? " serve_up" : ""),
      ]),
    ...(s.serve.oauth.claim ? ["  use_backend claim if !serve_up"] : []),
    "  default_backend serve",
    "",
    "backend serve",
    ...(s.serve.oauth.claim
      ? [
        "  option httpchk",
        "  http-check send meth GET uri /ready ver HTTP/1.1 hdr Host 127.0.0.1:" +
        s.serve.port,
        "  server serve 127.0.0.1:" + s.serve.port + " check inter 2s",
        "",
        "backend claim",
        "  server claim 127.0.0.1:" + s.serve.oauth.claim.port,
      ]
      : ["  server serve 127.0.0.1:" + s.serve.port]),
    "",
  ].join("\n");
}

export function proxyUnit(s: HubSettings) {
  const l = s.layout;
  return [
    "[Unit]",
    "Description=HAProxy in front of " + l.unit,
    "After=network-online.target " + l.unit + ".service",
    "Wants=network-online.target",
    "",
    "[Service]",
    "ExecStartPre=/usr/sbin/haproxy -c -q -f " + l.proxyConfig,
    "ExecStart=/usr/sbin/haproxy -Ws -f " + l.proxyConfig,
    "ExecReload=/bin/kill -USR2 $MAINPID",
    "Restart=on-failure",
    "RestartSec=5",
    "Type=notify",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

async function sha256(data: Uint8Array | string) {
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data;
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  ).toHex();
}

/** What a run did, one entry per step. Nothing here is secret. */
const step = z.strictObject({
  step: z.string(),
  result: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])),
});
export const hubRecord = z.strictObject({
  host: z.string(),
  phase: z.enum(["inspect", "installed", "sources"]),
  release: z.string(),
  configDigest: hash.optional(),
  /** Device sign-in: the serve waits for an admin to approve it. */
  signIn: z.literal("pending").optional(),
  /** Claim mode: open (waiting for its owner), claiming, or claimed. */
  claim: z.strictObject({
    state: z.enum(["open", "claiming", "claimed"]),
    windowEnds: z.string().optional(),
    /** This install made the claim code (the vault key was empty). */
    codeMade: z.boolean().optional(),
    by: z.string().optional(),
    at: z.string().optional(),
  }).optional(),
  files: z.array(z.strictObject({ path: z.string(), sha256: hash })),
  secrets: z.array(z.strictObject({
    path: z.string(),
    sha256: hash,
    outcome: z.literal("delivered"),
  })),
  steps: z.array(step),
});
export type HubRecord = z.infer<typeof hubRecord>;

export interface HubRuntime {
  remote: Remote;
  deliver: DeliverSecret;
  /** A secret file's bytes, read from its vault key at use. */
  secret(ref: { vault: string; key: string }): Promise<string>;
  /** The claim code in its vault key; a new one put there when it is empty. */
  claimCode?(ref: { vault: string; key: string }): Promise<
    { code: string; made: boolean }
  >;
  /** Now, in ms (tests set it). */
  now?(): number;
  /** One deadline for the whole run, in ms. */
  timeoutMs?: number;
}

export class HubStepError extends Error {
  constructor(readonly step: string, readonly reason: string) {
    super("hub step " + step + " failed: " + reason);
  }
}

const reply = z.record(
  z.string(),
  z.union([z.string(), z.boolean(), z.number()]),
);

class Run {
  readonly steps: HubRecord["steps"] = [];
  readonly #until: number;
  constructor(readonly s: HubSettings, readonly rt: HubRuntime) {
    this.#until = performance.now() + (rt.timeoutMs ?? 900000);
  }
  remaining() {
    const ms = Math.ceil(this.#until - performance.now());
    if (ms <= 0) throw new HubStepError("deadline", "timeout");
    return ms;
  }
  get target(): SshTarget {
    return this.s.target;
  }
  async op(name: string, ...args: string[]) {
    for (const a of args) {
      // Every argument is a value checked above; none holds a quote or space.
      if (!/^[A-Za-z0-9/._:=+@-]{1,300}$/.test(a)) {
        throw new HubStepError(name, "argument");
      }
    }
    const argv = ["/bin/sh", "-c", hubScript, "swamp-hub", name, ...args];
    let stdout: string;
    try {
      stdout = await this.rt.remote.exec(this.target, argv, this.remaining());
    } catch {
      throw new HubStepError(name, "command");
    }
    let parsed: Record<string, string | boolean | number>;
    try {
      parsed = reply.parse(JSON.parse(stdout));
    } catch {
      throw new HubStepError(name, "reply");
    }
    if (typeof parsed.error === "string") {
      throw new HubStepError(name, parsed.error);
    }
    this.steps.push({ step: name, result: parsed });
    return parsed;
  }
  async put(file: RemoteFile, content: string | Uint8Array) {
    const data = typeof content === "string"
      ? new TextEncoder().encode(content)
      : content;
    try {
      await this.rt.remote.copy(this.target, file, data, this.remaining());
    } catch {
      throw new HubStepError("copy " + file.path, "copy");
    }
    return { path: file.path, sha256: await sha256(data) };
  }
}

function settingsOf(input: unknown): HubSettings {
  const parsed = hubSettings.safeParse(input);
  if (!parsed.success) throw new HubStepError("settings", "invalid");
  const s = parsed.data;
  // As for secret delivery: root, or the service account itself (which can
  // install only where it may write, as in the offline tests).
  if (s.target.user !== "root" && s.target.user !== s.layout.owner) {
    throw new HubStepError("settings", "user");
  }
  return s;
}

/** Read-only: what is on the machine now. Changes nothing. */
export async function inspectHub(
  input: unknown,
  rt: HubRuntime,
): Promise<HubRecord> {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  try {
    await rt.remote.verify(s.target);
  } catch {
    throw new HubStepError("verify", "target");
  }
  const l = s.layout;
  await run.op("probe", l.root, l.owner, l.binary, l.unitDir, l.unit);
  let claim: HubRecord["claim"];
  if (s.serve.oauth.claim) {
    const st = await run.op("claim-state", l.root);
    if (st.claim === "claimed" || st.claim === "claiming") {
      claim = {
        state: st.claim,
        ...(st.by ? { by: String(st.by) } : {}),
        ...(st.at ? { at: new Date(Number(st.at) * 1000).toISOString() } : {}),
      };
    } else if (
      Number(st.windowEnds) * 1000 > (rt.now?.() ?? Date.now())
    ) {
      claim = {
        state: "open",
        windowEnds: new Date(Number(st.windowEnds) * 1000).toISOString(),
      };
    }
  }
  return {
    host: s.target.host,
    phase: "inspect",
    ...(claim ? { claim } : {}),
    release: s.release.version,
    files: [],
    secrets: [],
    steps: run.steps,
  };
}

/**
 * Install or bring up to date: binary, account, repo, config, secrets,
 * units, then readiness and the configured federation role. Safe to repeat:
 * an unchanged run restarts nothing.
 */
export async function installHub(
  input: unknown,
  rt: HubRuntime,
): Promise<HubRecord> {
  const s = settingsOf(input);
  const run = new Run(s, rt);
  const l = s.layout;
  const r = s.release;
  try {
    await rt.remote.verify(s.target);
  } catch {
    throw new HubStepError("verify", "target");
  }
  const probe = await run.op(
    "probe",
    l.root,
    l.owner,
    l.binary,
    l.unitDir,
    l.unit,
  );
  if (probe.arch !== "x86_64") throw new HubStepError("probe", "arch");
  if ((probe.uid === 0) !== (s.target.user === "root")) {
    throw new HubStepError("probe", "user");
  }
  await run.op(
    "binary",
    r.url,
    r.archive,
    String(r.archiveSize),
    r.binary,
    String(r.binarySize),
    r.version,
    l.binary,
  );
  await run.op("account", l.owner, l.root);
  const claim = s.serve.oauth.claim;
  let state: Record<string, string | boolean | number> | undefined;
  if (claim) {
    state = await run.op("claim-state", l.root);
    // Never re-arm a claim over a Hub that already has an owner.
    if (state.admins === true && state.claim === "unclaimed") {
      throw new HubStepError("claim-state", "admin-exists");
    }
  }
  const claimed = state?.claim === "claimed";
  const unclaimed = state !== undefined && state.claim === "unclaimed";
  if (state?.claim === "claiming") {
    // The claim page holds the lock and is finishing; nothing to do yet.
    return {
      host: s.target.host,
      phase: "installed",
      release: r.version,
      claim: { state: "claiming", by: String(state.by ?? "") || undefined },
      files: [],
      secrets: [],
      steps: run.steps,
    };
  }
  // Before the claim, swamp has no sign-in on the Hub: the claim makes one.
  if (!unclaimed) await run.op("repo", l.owner, l.root, l.binary);

  const files = [];
  const owned = (path: string): RemoteFile => ({
    path,
    mode: "0600",
    owner: l.owner,
  });
  // System files are root's; a service-account login (tests) owns its own.
  const rootFile = (path: string): RemoteFile => ({
    path,
    mode: "0600",
    owner: s.target.user === "root" ? "root" : l.owner,
  });
  // In claim mode the claim page writes serve.yaml from this template.
  files.push(
    claim
      ? await run.put(owned(claimDir(l) + "/serve.yaml.in"), serveYaml(s))
      : await run.put(owned(l.root + "/repo/.swamp/serve.yaml"), serveYaml(s)),
  );

  const secrets: HubRecord["secrets"] = [];
  for (
    const [name, ref] of [
      ["club-api-key", s.secrets.clubApiKey],
      ["oauth-client-secret", s.secrets.oauthClientSecret],
    ] as const
  ) {
    if (!ref) continue;
    const path = l.root + "/secrets/" + name;
    let value: string;
    try {
      value = await rt.secret(ref);
    } catch {
      throw new HubStepError("secret " + name, "vault");
    }
    const data = new TextEncoder().encode(value);
    try {
      await rt.deliver(s.target, owned(path), data, run.remaining());
    } catch (error) {
      const code = error instanceof Error && /: ([a-z-]+)$/.exec(error.message);
      throw new HubStepError("secret " + name, code ? code[1] : "failed");
    }
    secrets.push({ path, sha256: await sha256(data), outcome: "delivered" });
  }

  // With no client, nothing can look the names up before the sign-in.
  const device = s.serve.oauth.clientId === undefined;
  if (!unclaimed) {
    const checked = await run.op(
      "check",
      l.owner,
      l.root,
      l.binary,
      device ? "role" : "full",
    );
    if (checked.federationRole !== (s.serve.federation?.role ?? "none")) {
      throw new HubStepError("check", "federation-role");
    }
  }

  const units = [l.unit];
  files.push(
    await run.put(
      rootFile(l.unitDir + "/" + l.unit + ".service"),
      serveUnit(s),
    ),
  );
  if (claim) {
    files.push(
      await run.put(
        rootFile(l.unitDir + "/" + l.unit + ".path"),
        servePathUnit(s),
      ),
      await run.put(
        rootFile(l.unitDir + "/" + claimUnitName(l) + ".service"),
        claimUnit(s),
      ),
    );
    units.push(l.unit + ".path");
  }
  if (s.proxy) {
    await run.op("proxy-package");
    files.push(await run.put(rootFile(l.proxyConfig), proxyConfig(s)));
    files.push(
      await run.put(
        rootFile(l.unitDir + "/" + proxyUnitName(l) + ".service"),
        proxyUnit(s),
      ),
    );
    units.push(proxyUnitName(l));
  }
  // A change of binary, files or secrets restarts; an unchanged run does not.
  const configDigest = await sha256(JSON.stringify({
    binary: r.binary,
    files,
    secrets: secrets.map((x) => x.sha256),
  }));
  await run.op("activate", l.root, configDigest, ...units);
  if (claim && unclaimed) {
    // Open (or reopen) the claim window: a fresh page config, the code's
    // digest only, and the claim page (re)started.
    if (!rt.claimCode) throw new HubStepError("claim-code", "vault");
    let code: { code: string; made: boolean };
    try {
      code = await rt.claimCode(claim.code);
    } catch {
      throw new HubStepError("claim-code", "vault");
    }
    const normal = normalClaimCode(code.code);
    if (normal.length < 16) throw new HubStepError("claim-code", "weak");
    const ends = Math.floor((rt.now?.() ?? Date.now()) / 1000) +
      claim.windowMinutes * 60;
    const windowId = crypto.randomUUID();
    const dir = claimDir(l);
    await run.put(owned(dir + "/claim.py"), claimService);
    await run.put(
      owned(dir + "/config.json"),
      claimConfig(s, await sha256(normal), ends, windowId),
    );
    await run.op("claim-arm", l.root, claimUnitName(l));
    return {
      host: s.target.host,
      phase: "installed",
      release: r.version,
      configDigest,
      claim: {
        state: "open",
        windowEnds: new Date(ends * 1000).toISOString(),
        codeMade: code.made,
      },
      files,
      secrets,
      steps: run.steps,
    };
  }
  const claimRecord = claimed
    ? {
      state: "claimed" as const,
      by: String(state!.by),
      at: new Date(Number(state!.at) * 1000).toISOString(),
    }
    : undefined;
  if (device) {
    const signIn = await run.op("signin", String(s.serve.port), l.unit, "60");
    if (signIn.signIn === "pending") {
      // The serve waits for an admin's approval. Its log has the address and
      // code; run install again once approved.
      return {
        host: s.target.host,
        phase: "installed",
        release: r.version,
        configDigest,
        signIn: "pending",
        ...(claimRecord ? { claim: claimRecord } : {}),
        files,
        secrets,
        steps: run.steps,
      };
    }
  }
  const ready = await run.op("ready", String(s.serve.port), "60");
  if (ready.anonymousHealth !== "401" && ready.anonymousHealth !== "403") {
    throw new HubStepError("ready", "anonymous-health");
  }
  return {
    host: s.target.host,
    phase: "installed",
    release: r.version,
    configDigest,
    ...(claimRecord ? { claim: claimRecord } : {}),
    files,
    secrets,
    steps: run.steps,
  };
}

/** The arguments of `sources`: an archive on the runner, by digest. */
export const sourcesArguments = z.object({
  archive: absolute,
  sha256: hash,
});

/**
 * Make an archive of extension sources (a `stage_source.ts` tree, tarred)
 * the serve's one local extension source, and restart it when that changed.
 * The archive is copied digest-checked; nothing here comes from a registry.
 */
export async function installSources(
  input: unknown,
  args: unknown,
  rt: HubRuntime,
): Promise<HubRecord> {
  const s = settingsOf(input);
  const parsed = sourcesArguments.safeParse(args);
  if (!parsed.success) throw new HubStepError("sources", "invalid");
  const { archive, sha256: want } = parsed.data;
  let data: Uint8Array;
  try {
    data = await Deno.readFile(archive);
  } catch {
    throw new HubStepError("sources", "archive");
  }
  if (await sha256(data) !== want) {
    throw new HubStepError("sources", "archive-digest");
  }
  if (data.length > maxPiece) throw new HubStepError("sources", "too-large");
  const run = new Run(s, rt);
  const l = s.layout;
  try {
    await rt.remote.verify(s.target);
  } catch {
    throw new HubStepError("verify", "target");
  }
  const file = await run.put(
    {
      path: l.root + "/sources/" + want + ".tar.gz",
      mode: "0600",
      owner: l.owner,
    },
    data,
  );
  await run.op("sources", l.owner, l.root, want, l.unit);
  await run.op("ready", String(s.serve.port), "60");
  return {
    host: s.target.host,
    phase: "sources",
    release: s.release.version,
    files: [file],
    secrets: [],
    steps: run.steps,
  };
}

interface HubContext {
  globalArgs?: unknown;
  definition: { name: string };
  runModel?: Parameters<typeof sshRemote>[0]["runModel"];
  readModelData: Parameters<typeof sshRemote>[0]["readModelData"];
  queryData?: Parameters<typeof sshRemote>[0]["queryData"];
  vaultService?: {
    get(vault: string, key: string): Promise<string>;
    put?(vault: string, key: string, value: string): Promise<void>;
  };
  writeResource: (
    spec: string,
    name: string,
    data: HubRecord,
  ) => Promise<{ name: string }>;
}

/**
 * The real runtime: `@swamp/ssh` through `context.runModel`, secret delivery
 * with the target's private key from its vault key, and the secret files
 * from theirs. All of it runs on the serve or in a local run, not on a
 * remote worker.
 */
export function hubRuntime(context: HubContext): HubRuntime {
  const read = (ref: { vault: string; key: string }) =>
    vaultValue(context, ref, "source-failed");
  return {
    remote: sshRemote(context),
    deliver: sshDeliverSecret((target) =>
      vaultValue(context, target.key, "key")
    ),
    secret: read,
    async claimCode(ref) {
      const vault = context.vaultService;
      if (!vault) throw new Error("no vault");
      let value = "";
      try {
        value = await vault.get(ref.vault, ref.key);
      } catch { /* an empty key gets a new code */ }
      if (typeof value === "string" && value !== "") {
        return { code: value, made: false };
      }
      if (!vault.put) throw new Error("vault is read-only");
      const code = newClaimCode();
      await vault.put(ref.vault, ref.key, code);
      return { code, made: true };
    },
  };
}

/**
 * `@ehazlett/swamp/serve-hub`: one definition per machine, its settings in
 * the global arguments (reviewed and versioned with the definition, never a
 * workflow input). `inspect` changes nothing; `install` does the rest.
 */
export function hubModel(runtime?: (context: HubContext) => HubRuntime) {
  const make = runtime ?? hubRuntime;
  const record = async (
    context: HubContext,
    run: (input: unknown, rt: HubRuntime) => Promise<HubRecord>,
  ) => {
    const data = hubRecord.parse(await run(context.globalArgs, make(context)));
    const handle = await context.writeResource("hub", data.phase, data);
    return { dataHandles: [handle] };
  };
  return {
    type: "@ehazlett/swamp/serve-hub",
    version: "2026.12.23.1",
    // Every version so far only added settings with a default.
    upgrades: ["2026.12.18.1", "2026.12.21.1", "2026.12.23.1"].map((
      toVersion,
    ) => ({
      toVersion,
      description: "Settings unchanged; new ones have a default",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    })),
    globalArguments: hubSettings,
    resources: {
      hub: {
        description:
          "What inspect saw or install did: steps, file digests, secret digests",
        schema: hubRecord,
        lifetime: "infinite",
        garbageCollection: 25,
      },
    },
    methods: {
      inspect: {
        description: "Read what is on the machine now. Changes nothing",
        arguments: z.object({}),
        execute: (_: unknown, context: HubContext) =>
          record(context, inspectHub),
      },
      sources: {
        description:
          "Make an archive of extension sources on the runner the serve's " +
          "local extension source, and restart it if that changed",
        arguments: sourcesArguments,
        execute: (args: unknown, context: HubContext) =>
          record(
            context,
            (input, rt) => installSources(input, args, rt),
          ),
      },
      install: {
        description:
          "Install or update the pinned serve, its config, secrets and units, " +
          "then check readiness and the federation role",
        arguments: z.object({}),
        execute: (_: unknown, context: HubContext) =>
          record(context, installHub),
      },
    },
  };
}
export const model = hubModel();
