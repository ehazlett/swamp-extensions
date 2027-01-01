/**
 * A member serve on the internet, behind Swamp Club sign-in: the serve in
 * OAuth mode with its dashboard, and an HAProxy on the member that takes plain
 * HTTP from the provider's load balancer alone and speaks TLS to the serve.
 *
 * A serve that has no OAuth client yet registers its own at its first start,
 * once a person approved a code at Swamp Club. Until then it answers nothing,
 * so the caller shows the code (`publishMember`), waits (`awaitSignIn`), and
 * takes it all back when nobody approves (`unpublishMember`). A client that is
 * registered is kept in the member's state, through backups and upgrades.
 */
import { z } from "npm:zod@4";
import { helperPayload } from "./member_helper.ts";
import { previousHelperDigests } from "./member_helper_previous.ts";
import {
  client,
  deliverFiles,
  execution,
  installed,
  observe,
  service,
  wanted,
} from "./install.ts";
import type { Channel } from "./remote.ts";
import { channel, type Runtime, validate } from "./runtime.ts";
import {
  bytes,
  check,
  defaultUnits,
  digest,
  type Layout,
  locked,
  type PublicAccess,
  type Settings,
  unit,
} from "./state.ts";

/** The port the load balancer reaches on the member. */
export const publicPort = 9080;
export const proxyUnitName = "swamp-serve-proxy.service";
const proxyFile = (l: Layout) =>
  (l.units ?? defaultUnits) + "/swamp-serve-proxy.cfg";

/** HAProxy's settings. Every value in them is from a checked schema. */
export function proxyConfig(l: Layout, p: PublicAccess) {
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
    "frontend public",
    "  bind :" + publicPort,
    "  tcp-request connection reject if !{ src " + p.source + " }",
    // The port after the name is the client's to add or leave out.
    "  http-request deny unless { req.hdr(host),field(1,:) -i " + p.hostname +
    " }",
    // A browser opening the address, never the CLI's WebSocket or a JSON
    // client, which share the path /.
    "  acl root path /",
    "  acl page method GET",
    "  acl html req.hdr(accept) -m sub text/html",
    "  acl upgrade req.hdr(upgrade) -m found",
    "  http-request redirect location /dashboard/ code 302 if root page html !upgrade",
    "  default_backend serve",
    "",
    "backend serve",
    "  server serve 127.0.0.1:9443 ssl verify required ca-file " + l.root +
    "/ca sni str(localhost) verifyhost localhost",
    "",
  ].join("\n");
}
/**
 * It stops and starts with the serve, whoever does that, so a new CA reaches
 * it with the restart that brings the new certificate.
 */
export const proxyUnit = (l: Layout) =>
  `[Unit]
Description=HAProxy in front of the swamp serve
After=network-online.target ${unit}
PartOf=${unit}
[Service]
ExecStartPre=/usr/sbin/haproxy -c -q -f ${proxyFile(l)}
ExecStart=/usr/sbin/haproxy -Ws -f ${proxyFile(l)}
Type=notify
Restart=on-failure
RestartSec=5
[Install]
WantedBy=${unit}
`;

/**
 * What the serve's own admin token needs in OAuth mode, where `--admins` takes
 * Swamp Club names only, and what a collective's people may see. All of it is
 * the member's own, made while the serve is stopped.
 */
export function publicGrants(p: PublicAccess) {
  return [
    ["user:serve-admin", "admin", "access:*"],
    ...p.collectives.flatMap((c) =>
      ["workflow:*", "behavior:*", "data:*"].map((on) => [
        "collective:" + c,
        "read",
        on,
      ])
    ),
  ];
}
const listing = z.object({
  grants: z.array(z.object({
    subject: z.object({ kind: z.string(), name: z.string() }),
    effect: z.string(),
    actions: z.array(z.string()),
    resource: z.object({ kind: z.string(), pattern: z.string() }),
    state: z.string(),
    source: z.string().optional(),
  })),
});

/** Where the sign-in stands. The code is for a person, and ends by itself. */
export const signIn = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready") }),
  z.strictObject({
    state: z.literal("waiting"),
    url: z.string().max(300).regex(/^https:\/\/[A-Za-z0-9.\/?=_%:-]+$/),
    code: z.string().regex(/^[A-Z0-9-]{4,32}$/),
  }),
  /** Neither ready nor asking yet. */
  z.strictObject({ state: z.literal("starting") }),
  /** The serve ended: its code did, or it refused its settings. */
  z.strictObject({
    state: z.literal("stopped"),
    why: z.enum(["key-scope", "people", "not-signed-in", "unknown"]).default(
      "unknown",
    ),
  }),
]);
export type SignIn = z.infer<typeof signIn>;

async function member<T>(
  input: unknown,
  r: Runtime,
  act: (c: Channel, config: Settings) => Promise<T>,
) {
  const config = validate(input, r);
  return await locked(r.dir, config, async (j) => {
    check(j.state.phase === "confirmed");
    const c = await channel(r, config, j.scope);
    if (!config.simulated) {
      await c.ensureHelper(
        await helperPayload(config.layout),
        await previousHelperDigests(config.layout),
      );
    }
    return await act(c, config);
  });
}
const ask = async (c: Channel, until: "code" | "ready") =>
  signIn.parse(await c.exec("sign-in", until));

/**
 * Put the member behind the sign-in its settings ask for (`public`), and say
 * whether a person has to approve it. The serve restarts. The same call again
 * goes on, or changes nothing.
 */
export function publishMember(input: unknown, r: Runtime): Promise<SignIn> {
  return member(input, r, async (c, config) => {
    const access = config.public;
    check(access);
    const g = await observe(c);
    installed(g);
    const pin = await wanted(config);
    const parts = {
      proxy: bytes(proxyConfig(config.layout, access)),
      "proxy-unit": bytes(proxyUnit(config.layout)),
      unit: bytes(service(config.layout, execution(config))),
    };
    const sums = await Promise.all(Object.values(parts).map(digest));
    if (g.service === pin && g.running) {
      const { proxied } = z.object({ proxied: z.boolean() }).parse(
        await c.exec("proxied", sums[0], sums[1]),
      );
      if (proxied) return await ask(c, "code");
    }
    r.say?.("Letting the people you named use the serve");
    if (g.running) await c.apply("stop", "systemctl", "stop", unit);
    const { grants } = listing.parse(await c.exec("access", client));
    for (const [subject, allow, on] of publicGrants(access)) {
      const there = grants.some((x) =>
        x.effect === "allow" && x.state === "active" &&
        // One swamp made from `--admins` ends with the restart that changes it.
        x.source !== "config" &&
        x.subject.kind + ":" + x.subject.name === subject &&
        x.actions.includes(allow) &&
        // swamp keeps a behavior grant under its older name.
        x.resource.kind.replace(/^model$/, "behavior") + ":" +
              x.resource.pattern === on
      );
      if (!there) await c.apply("public-grant", subject, allow, on);
    }
    // The key as the Hub has it now: a new one may be what this waited for.
    await deliverFiles(c, r.sources, ["club", "signin"]);
    for (const [name, data] of Object.entries(parts)) await c.put(name, data);
    r.say?.("Starting the serve with Swamp Club sign-in");
    await c.apply("publish", ...sums);
    check((await observe(c)).service === pin);
    return await ask(c, "code");
  });
}

/** Wait up to most of a minute for the serve to be past its sign-in. */
export function awaitSignIn(input: unknown, r: Runtime): Promise<SignIn> {
  return member(input, r, (c) => ask(c, "ready"));
}

/**
 * The member off the internet: no proxy, and the unit without `public`, which
 * the settings leave out by now (`publicBefore` names what it had). Safe to
 * repeat.
 */
export function unpublishMember(input: unknown, r: Runtime): Promise<void> {
  return member(input, r, async (c, config) => {
    check(!config.public);
    const g = await observe(c);
    installed(g);
    const pin = await wanted(config);
    // Off first: whatever comes after it, nothing is let in any more.
    await c.apply("unpublish");
    if (g.service === pin && g.running) return;
    await c.put("unit", bytes(service(config.layout, execution(config))));
    // A serve that waits for its sign-in runs, and is restarted like any.
    await c.apply("reconfigure", unit, pin);
    if (!g.running) {
      await c.apply("start", "systemctl", "enable", "--now", unit);
    }
    check((await observe(c)).service === pin);
  });
}
