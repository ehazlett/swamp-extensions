/**
 * `@ehazlett/gateway/edge` (behavior `gateway-<worker>`): nox-gateway on one
 * edge host — every inbound connection lands here. Its methods run on that
 * host's worker:
 *
 * - `install`: the unit, an unprivileged user that may bind low ports, the
 *   listen addresses; starts it with no routes.
 * - `apply`: writes the route table and certificates, checks the config, and
 *   reloads in place (open connections and sockets stay). A config the
 *   gateway refuses is never put in place.
 * - `status`, `remove`.
 *
 * The binary (nox-gateway, built from nox's source) comes from the pinned
 * helper release vm's helpers ship in (checksum verified), or from a mirror
 * of it named with `binarySource`. On a host nox manages it keeps coming from
 * nox: from nox-bootstrap, else from the nox UI its console agent uses,
 * unless a source is chosen. It goes to /opt/vm/nox-gateway/ (or where
 * nox-bootstrap put it, /opt/nox/nox-gateway/).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import {
  denoRunner,
  pathExists,
  type Runner,
  sleep,
  writeFileAtomic,
  writeIfChanged,
} from "../_lib/host/exec.ts";
import { Systemd } from "../_lib/host/systemd.ts";
import { certInfo } from "../pki/_lib/pki.ts";
import { EdgePortSchema } from "./_lib/edgeports.ts";
import { LbAccessSchema } from "./_lib/access.ts";
import {
  agentSource,
  fetchGateway,
  gatewayBin,
  HOST_BIN,
  installGatewayRelease,
} from "../_lib/host/components.ts";
import { checkCaCert, resolveHelperSource } from "../_lib/host/release.ts";
import {
  acceptedConfig,
  type ApplyCert,
  ApplyCertSchema,
  binaryRoute,
  type BinarySource,
  BinarySourceSchema,
  configHash,
  GATEWAY_BINARY_SOURCE,
  GATEWAY_CERTS,
  GATEWAY_CONFIG,
  GATEWAY_ETC,
  GATEWAY_LISTEN,
  GATEWAY_SSH_HOST_KEY,
  GATEWAY_UNIT,
  GATEWAY_UPSTREAM_CAS,
  GATEWAY_USER,
  type GatewayStatus,
  GatewayStatusSchema,
  type ListenConfig,
  ListenSchema,
  renderConfig,
  renderUnit,
  RouteSchema,
  SshConfigSchema,
  themeFor,
  unitRunsSame,
  usedCertificates,
} from "./_lib/gateway.ts";

const BOOTSTRAP_BIN = "/usr/local/bin/nox-bootstrap";

const GlobalArgs = z.object({
  worker: z.string().min(1).describe("The edge host's worker name"),
});

const GatewaySchema = z.object({
  worker: z.string(),
  installed: z.boolean(),
  active: z.boolean(),
  listen: ListenSchema.nullable(),
  version: z.string().nullable(),
  /** nox-host's version here (null: not installed). Overlay networks don't need it (the overlay member applies them itself). */
  noxHost: z.string().nullable().optional(),
  config: z.string().nullable().describe("Hash of the config being served"),
  appliedAt: z.string().nullable(),
  status: GatewayStatusSchema.nullable(),
  checkedAt: z.string(),
});
type Gateway = z.infer<typeof GatewaySchema>;

type Ctx = {
  globalArgs: z.infer<typeof GlobalArgs>;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  _runner?: Runner;
};

const InstallArgs = z.object({
  upgrade: z.boolean().default(false).describe(
    "Fetch nox-gateway again (the newest pinned helper release, or nox-bootstrap / the console agent's nox UI on a host nox manages) and restart onto it",
  ),
  binarySource: z.string().default("").describe(
    "Where nox-gateway comes from, kept for later installs: 'default' (the public helper release), 'nox:<nox UI URL>' (a nox UI's mirror), or a URL template with {version}, {helper} (nox-gateway), {kind} (gateway) and {arch} (x86_64/aarch64). Empty: the one kept from an earlier install, else nox-bootstrap or the console agent's nox UI on a host nox manages, else the public release",
  ),
  binaryVersion: z.string().default("").describe(
    "Helper release to take nox-gateway from ({version}); needs binarySha256 unless it is pinned. Empty: the newest pinned release with nox-gateway",
  ),
  binarySha256: z.string().default("").describe(
    "SHA-256 of a nox-gateway build of one's own (with binaryVersion). Empty: the release's pin",
  ),
  binaryCaCert: z.string().default("").describe(
    "PEM of a private CA the source's certificate is signed by; kept for later installs. Empty: unchanged ('default' as binarySource clears it)",
  ),
  http: z.string().nullable().default(":80"),
  https: z.string().default(":443"),
  status: z.string().default("127.0.0.1:7491"),
});
const HostPortArg = z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, "host:port");

const ApplyArgs = z.object({
  routes: z.array(RouteSchema).default([]),
  certificates: z.array(ApplyCertSchema).default([]).describe(
    "Every issued certificate's chain and key; the ones routes use are written",
  ),
  acmeHttp01: HostPortArg.or(z.literal("")).nullish().describe(
    "Where the edge forwards ACME HTTP-01 challenges (the ACME client on serve, host:port); null: not forwarded",
  ),
  ssh: SshConfigSchema.nullish().describe(
    "The SSH jump host (users, VMs); null or disabled: none",
  ),
  sshHostKey: z.string().nullish().meta({ sensitive: true }).describe(
    "The jump host's private key (the same on every edge)",
  ),
  ports: z.array(EdgePortSchema).default([]).describe(
    "Published TCP/UDP ports, each relayed to a load balancer's listener",
  ),
  access: z.array(LbAccessSchema).default([]).describe(
    "Who may reach each load balancer (gateway-routes' access table); one without an entry is public. A list that isn't public needs a nox-gateway with the feature access: an older one refuses the config",
  ),
  // Not checked here: a theme apply can't use is left out, and never fails it.
  theme: z.unknown().optional().describe(
    "The error page's colors (gateway-routes' theme): {dark, light}, one or both, each surface-0, surface-1, line, fg, fg-dim and fg-faint as #rrggbb; null: nox-gateway's own. Left out, and logged, when this edge's nox-gateway doesn't take it",
  ),
});

function requireLinux() {
  if (Deno.build.os !== "linux") {
    throw new Error("nox-gateway runs on Linux hosts");
  }
}

async function gid(runner: Runner): Promise<number> {
  const r = await runner.run("getent", ["group", GATEWAY_USER], {
    allowFailure: true,
  });
  const g = Number(r.stdout.split(":")[2]);
  if (r.code !== 0 || !Number.isInteger(g)) {
    throw new Error(`group ${GATEWAY_USER} is missing; run install`);
  }
  return g;
}

/** Write a file only the gateway's group can read (keys). */
async function writeSecret(path: string, text: string, group: number) {
  const tmp = `${path}.nox-tmp`;
  await Deno.writeTextFile(tmp, text, { mode: 0o600 });
  await Deno.chown(tmp, 0, group);
  await Deno.chmod(tmp, 0o640);
  await Deno.rename(tmp, path);
}

async function readListen(): Promise<ListenConfig | null> {
  try {
    return ListenSchema.parse(
      JSON.parse(await Deno.readTextFile(GATEWAY_LISTEN)),
    );
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

async function readStatus(
  runner: Runner,
  listen: ListenConfig | null,
): Promise<GatewayStatus | null> {
  const args = ["status", "--config", GATEWAY_CONFIG];
  if (listen) args.push("--addr", listen.status);
  const r = await runner.run(gatewayBin(), args, { allowFailure: true });
  if (r.code !== 0) return null;
  return GatewayStatusSchema.parse(JSON.parse(r.stdout));
}

async function record(ctx: Ctx, runner: Runner, patch: Partial<Gateway> = {}) {
  const sd = new Systemd(runner);
  const listen = await readListen();
  const unit = await sd.show(GATEWAY_UNIT).catch(() => null);
  const active = unit?.activeState === "active";
  const status = active ? await readStatus(runner, listen) : null;
  const prev = GatewaySchema.safeParse(await ctx.readResource("gateway"));
  const g = GatewaySchema.parse({
    worker: ctx.globalArgs.worker,
    installed: listen !== null &&
      (await pathExists(`${sd.unitDir}/${GATEWAY_UNIT}`)),
    active,
    listen,
    version: status?.version ?? null,
    noxHost: await noxHostVersion(runner),
    config: status?.config ?? null,
    appliedAt: prev.success ? prev.data.appliedAt : null,
    status,
    checkedAt: new Date().toISOString(),
    ...patch,
  });
  return { dataHandles: [await ctx.writeResource("gateway", "gateway", g)] };
}

/** nox-host's version on this machine (null: not installed). */
async function noxHostVersion(runner: Runner): Promise<string | null> {
  if (!(await pathExists(HOST_BIN))) return null;
  const r = await runner.run(HOST_BIN, ["version"], { allowFailure: true });
  return r.code === 0 ? r.stdout.trim() || "unknown" : null;
}

/** Who holds a TCP port (from `ss -Hltnp`), other than nox-gateway. */
async function portHolder(
  runner: Runner,
  addr: string,
): Promise<string | null> {
  const port = addr.slice(addr.lastIndexOf(":") + 1);
  const r = await runner.run("ss", ["-Hltnp", `sport = :${port}`], {
    allowFailure: true,
  });
  const line = r.stdout.split("\n").find((l) => l.trim());
  if (!line || line.includes('"nox-gateway"')) return null;
  return line.match(/users:\(\("([^"]+)"/)?.[1] ?? "another process";
}

/** The release source an earlier install kept, if any. */
async function keptSource(): Promise<BinarySource | null> {
  try {
    return BinarySourceSchema.parse(
      JSON.parse(await Deno.readTextFile(GATEWAY_BINARY_SOURCE)),
    );
  } catch {
    return null;
  }
}

/**
 * The release source after this install: a given source replaces the kept
 * one ('default' also drops a kept CA unless a new one comes with it); a
 * given CA replaces the kept one. Null: none chosen, ever.
 */
export function chooseSource(
  kept: BinarySource | null,
  a: z.infer<typeof InstallArgs>,
): BinarySource | null {
  const src = a.binarySource.trim();
  const ca = a.binaryCaCert.trim();
  if (!src && !ca) return kept;
  if (src) resolveHelperSource(src); // vet it before anything changes
  return {
    source: src || kept?.source || null,
    caCert: ca
      ? checkCaCert(ca)
      : src === "default"
      ? null
      : kept?.caCert ?? null,
  };
}

/**
 * Put nox-gateway in place (`refresh`: even when a copy is here, an
 * upgrade): from the helper release (or the mirror chosen), or on a host nox
 * manages with no source chosen, from nox (nox-bootstrap when it's here, else
 * the UI the console agent uses).
 */
async function ensureBinary(
  ctx: Ctx,
  runner: Runner,
  refresh: boolean,
  source: BinarySource | null,
  a: z.infer<typeof InstallArgs>,
) {
  if (!refresh && (await pathExists(gatewayBin()))) return;
  const agent = await agentSource();
  const route = binaryRoute({
    sourceChosen: source !== null || !!a.binaryVersion.trim() ||
      !!a.binarySha256.trim(),
    bootstrap: await pathExists(BOOTSTRAP_BIN),
    agent: agent !== null,
  });
  if (route === "bootstrap") {
    ctx.logger.info(
      "Fetching nox components (nox-bootstrap update) for nox-gateway",
    );
    const ver = async () =>
      (await runner.run(BOOTSTRAP_BIN, ["version"], { allowFailure: true }))
        .stdout.trim();
    const update = async () => {
      const r = await runner.run(BOOTSTRAP_BIN, ["update"], {
        allowFailure: true,
      });
      if (r.code !== 0) {
        throw new Error(
          `nox-bootstrap update: ${(r.stderr || r.stdout).trim().slice(-800)}`,
        );
      }
    };
    const before = await ver();
    await update();
    // An update that replaced nox-bootstrap itself ran the old one's component list (an edge's
    // didn't include nox-host); the new one fetches what this role gets now.
    const after = await ver();
    if (before && after && before !== after) {
      ctx.logger.info(
        "nox-bootstrap {from} → {to}; updating again with the new one",
        { from: before, to: after },
      );
      await update();
    }
  } else if (route === "agent") {
    ctx.logger.info("{line}", {
      line: await fetchGateway(runner, agent!.url, agent!.caFile),
    });
  } else {
    ctx.logger.info("{line}", {
      line: await installGatewayRelease(runner, {
        source: source?.source,
        caCert: source?.caCert,
        version: a.binaryVersion,
        sha256: a.binarySha256,
      }),
    });
  }
  if (!(await pathExists(gatewayBin()))) {
    throw new Error(
      route === "release"
        ? `nox-gateway isn't at ${gatewayBin()} after fetching it`
        : "the nox UI this host joined through doesn't serve nox-gateway yet (update it, or pass binarySource: default for the public release)",
    );
  }
}

/**
 * Wait for the gateway to serve the config with this hash (loaded after
 * `since`, when given: a reload of the same file re-reads its certificates),
 * or say why it doesn't.
 */
async function awaitConfig(
  runner: Runner,
  listen: ListenConfig,
  hash: string,
  since?: string,
): Promise<GatewayStatus> {
  let last: GatewayStatus | null = null;
  for (let i = 0; i < 50; i++) {
    last = await readStatus(runner, listen);
    if (last?.config === hash && (!since || last.loadedAt !== since)) {
      return last;
    }
    if (last?.reloadError) {
      throw new Error(`the gateway refused the config: ${last.reloadError}`);
    }
    await sleep(200);
  }
  throw new Error(
    `the gateway didn't load config ${hash} (serving ${
      last?.config ?? "nothing"
    })`,
  );
}

/** Wait for the gateway to report this version (after an upgrade in place). */
async function awaitVersion(
  runner: Runner,
  listen: ListenConfig,
  version: string,
): Promise<void> {
  let last: string | null = null;
  for (let i = 0; i < 60; i++) {
    last = (await readStatus(runner, listen))?.version ?? null;
    if (last === version) return;
    await sleep(500);
  }
  throw new Error(
    `nox-gateway didn't come up as ${version} (it reports ${
      last ?? "nothing"
    })`,
  );
}

async function journalTail(runner: Runner): Promise<string> {
  return (await new Systemd(runner).journal(GATEWAY_UNIT, 15)).trim().split(
    "\n",
  ).slice(-6).join("; ");
}

/** The `@ehazlett/gateway/edge` behavior: nox-gateway on one edge host. */
export const behavior = {
  type: "@ehazlett/gateway/edge",
  version: "2026.12.27.2",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description:
        "apply takes acmeHttp01 (forward ACME HTTP-01 challenges); routes may have a parent",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.2",
      description: "apply takes ssh and sshHostKey (the SSH jump host)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.3",
      description:
        "Edge status keeps each route's lastOkAt (when its upstream last answered); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "apply takes ports (published TCP/UDP ports relayed to load balancers); edge status records them",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.2",
      description:
        "install upgrades in place without a gap (SIGUSR2 handoff, notify unit) and keeps the whole served config; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.3",
      description:
        "Edge data reports nox-host's version (noxHost); an upgrade runs nox-bootstrap update again when the first replaced nox-bootstrap, so an edge gets nox-host at once; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "The public port pool is 28000-32678 (was 28000-29999); arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/gateway; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "leave also refuses while VMs run on vm@ units (vm's unit name since its host-side rename), not only nox-vm@; nox-host's version is read from /opt/vm (or /opt/nox on a host vm hasn't moved); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.2",
      description:
        "install fetches nox-gateway from the pinned helper release (or a mirror: new optional binarySource, binaryCaCert, binaryVersion, binarySha256) on any host; hosts nox manages keep nox's route unless a source is chosen; data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.26.1",
      description:
        "apply takes access (who may reach each load balancer) and writes allow lists for the ones that aren't public; edge status records them and the gateway's features; other arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.27.2",
      description:
        "apply takes theme (the error page's colors) and writes it when the running nox-gateway knows it; a config refused with it is tried without; edge status records it; other arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgs,
  resources: {
    gateway: {
      description:
        "This edge's gateway: installed, running, listen addresses, the config it serves, routes and certificates",
      schema: GatewaySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    adopt: adoptMethod,
    install: {
      description:
        "Install nox-gateway as a service (user nox-gateway, may bind low ports), with these listen addresses and no routes yet. Changing an address restarts it.",
      arguments: InstallArgs,
      execute: async (a: z.infer<typeof InstallArgs>, ctx: Ctx) => {
        requireLinux();
        const runner = ctx._runner ?? denoRunner;
        const sd = new Systemd(runner);
        const listen = ListenSchema.parse({
          http: a.http || null,
          https: a.https,
          status: a.status,
        });
        const before = (await pathExists(gatewayBin()))
          ? (await runner.run(gatewayBin(), ["version"], {
            allowFailure: true,
          }))
            .stdout.trim()
          : null;
        const kept = await keptSource();
        const source = chooseSource(kept, a);
        await ensureBinary(ctx, runner, a.upgrade, source, a);
        const after = (await runner.run(gatewayBin(), ["version"])).stdout
          .trim();
        const upgraded = before !== null && before !== after;
        if (upgraded) {
          ctx.logger.info("nox-gateway {from} → {to}", {
            from: before,
            to: after,
          });
        }
        for (
          const addr of [listen.https, listen.http].filter((x): x is string =>
            !!x
          )
        ) {
          const who = await portHolder(runner, addr);
          if (who) throw new Error(`${addr} is in use by ${who}`);
        }
        if (
          (await runner.run("getent", ["passwd", GATEWAY_USER], {
            allowFailure: true,
          })).code !== 0
        ) {
          await runner.run("useradd", [
            "--system",
            "--user-group",
            "--no-create-home",
            "--home-dir",
            "/nonexistent",
            "--shell",
            "/usr/sbin/nologin",
            GATEWAY_USER,
          ]);
          ctx.logger.info("Created user {u}", { u: GATEWAY_USER });
        }
        const group = await gid(runner);
        for (const d of [GATEWAY_ETC, GATEWAY_CERTS, GATEWAY_UPSTREAM_CAS]) {
          await Deno.mkdir(d, { recursive: true });
          await Deno.chown(d, 0, group);
          await Deno.chmod(d, 0o750);
        }
        if (source && JSON.stringify(source) !== JSON.stringify(kept)) {
          await writeFileAtomic(
            GATEWAY_BINARY_SOURCE,
            JSON.stringify(source, null, 2) + "\n",
            0o644,
          );
        }
        const prevListen = await readListen();
        const listenChanged = await writeIfChanged(
          GATEWAY_LISTEN,
          JSON.stringify(listen, null, 2) + "\n",
          0o644,
        );
        // Keep everything the edge already serves (routes, certificates, ports, the
        // jump host, ACME forwarding); only the listen addresses are install's. A
        // first install serves nothing.
        let served: Record<string, unknown> = { certificates: [], routes: [] };
        try {
          const { listen: _l, ...cur } = JSON.parse(
            await Deno.readTextFile(GATEWAY_CONFIG),
          );
          served = { certificates: [], routes: [], ...cur };
        } catch { /* first install */ }
        const cfg = JSON.stringify(
          {
            listen: {
              http: listen.http ?? "",
              https: listen.https,
              status: listen.status,
            },
            ...served,
          },
          null,
          2,
        ) + "\n";
        await writeSecret(GATEWAY_CONFIG, cfg, group);
        const unit = renderUnit(gatewayBin());
        const prevUnit = await Deno.readTextFile(
          `${sd.unitDir}/${GATEWAY_UNIT}`,
        ).catch(() => null);
        const unitWritten = await sd.writeUnit(GATEWAY_UNIT, unit);
        if (unitWritten) await sd.daemonReload();
        // A unit that changed only its labels (comments, Description=) doesn't restart the edge.
        const unitChanged = unitWritten &&
          (prevUnit === null || !unitRunsSame(prevUnit, unit));
        const st = await sd.show(GATEWAY_UNIT);
        const running = st.activeState === "active"
          ? await readStatus(runner, prevListen ?? listen)
          : null;
        if (st.activeState !== "active") {
          await sd.systemctl("enable", "--now", GATEWAY_UNIT);
        } else if (
          upgraded && !unitChanged && !(listenChanged && prevListen !== null) &&
          running?.handoff === true
        ) {
          // Upgrade in place: the new binary takes the sockets, so the edge never stops accepting.
          ctx.logger.info(
            "Upgrading nox-gateway in place (the new binary takes the listening sockets)",
          );
          await sd.systemctl(
            "kill",
            "--kill-whom=main",
            "--signal=SIGUSR2",
            GATEWAY_UNIT,
          );
          await awaitVersion(runner, listen, after).catch(async (e) => {
            throw new Error(
              `${(e as Error).message}; journal: ${await journalTail(runner)}`,
            );
          });
        } else if (
          unitChanged || upgraded || (listenChanged && prevListen !== null)
        ) {
          ctx.logger.info(
            "Restarting nox-gateway (its binary, unit or listen addresses changed)",
          );
          await sd.systemctl("restart", GATEWAY_UNIT);
        } else {
          await sd.systemctl("enable", GATEWAY_UNIT);
        }
        try {
          await awaitConfig(runner, listen, await configHash(cfg));
        } catch (e) {
          throw new Error(
            `${(e as Error).message}; journal: ${await journalTail(runner)}`,
          );
        }
        ctx.logger.info("nox-gateway runs: https {https}, http {http}", {
          https: listen.https,
          http: listen.http ?? "off",
        });
        return await record(ctx, runner);
      },
    },
    apply: {
      description:
        "Serve this route table: write the certificates its routes use, check the config with nox-gateway, then reload in place. A refused config leaves the running one alone; one refused only for its theme is served without it.",
      arguments: ApplyArgs,
      execute: async (a: z.infer<typeof ApplyArgs>, ctx: Ctx) => {
        requireLinux();
        const runner = ctx._runner ?? denoRunner;
        const listen = await readListen();
        if (!listen) {
          throw new Error("nox-gateway isn't installed here (run install)");
        }
        const group = await gid(runner);
        const certs: ApplyCert[] = a.certificates;
        const ssh = a.ssh?.enabled && a.sshHostKey ? a.ssh : null;
        if (a.ssh?.enabled && !a.sshHostKey) {
          ctx.logger.info(
            "The SSH jump host has no host key yet; leaving it off",
          );
        }
        const sd = new Systemd(runner);
        const { theme, leftOut } = themeFor(
          a.theme,
          a.theme == null ||
            (await sd.show(GATEWAY_UNIT)).activeState !== "active"
            ? null
            : await readStatus(runner, listen).catch(() => null) ?? "unknown",
        );
        const noTheme = (why: string) =>
          ctx.logger.info("Left the error pages' theme out: {why}", { why });
        if (leftOut) noTheme(leftOut);
        const configs = [...(theme ? [theme] : []), null].map((t) =>
          renderConfig(
            listen,
            a.routes,
            certs,
            a.acmeHttp01 || null,
            ssh,
            a.ports,
            a.access,
            t,
          )
        );
        const used = new Set(usedCertificates(a.routes));
        // A renewed certificate or a new upstream CA changes files, not the config: reload for those too.
        let filesChanged = false;
        const differs = async (path: string, text: string) =>
          (await Deno.readTextFile(path).catch(() => null)) !== text;
        for (const c of certs) {
          if (!used.has(c.name)) continue;
          const crt = `${GATEWAY_CERTS}/${c.name}.crt`,
            key = `${GATEWAY_CERTS}/${c.name}.key`;
          if (await differs(crt, c.chain)) {
            await writeFileAtomic(crt, c.chain, 0o644);
            filesChanged = true;
          }
          if (await differs(key, c.key)) {
            await writeSecret(key, c.key, group);
            filesChanged = true;
          }
        }
        if (ssh && (await differs(GATEWAY_SSH_HOST_KEY, a.sshHostKey!))) {
          await writeSecret(GATEWAY_SSH_HOST_KEY, a.sshHostKey!, group);
          filesChanged = true;
        }
        for (const r of a.routes) {
          const pem = `${GATEWAY_UPSTREAM_CAS}/${r.name}.pem`;
          if (r.upstreamCA && (await differs(pem, r.upstreamCA))) {
            await writeFileAtomic(pem, r.upstreamCA, 0o644);
            filesChanged = true;
          }
        }
        const next = `${GATEWAY_CONFIG}.next`;
        const cfg = await acceptedConfig(
          runner,
          gatewayBin(),
          next,
          configs,
          (path, text) => writeSecret(path, text, group),
          noTheme,
        );
        const hash = await configHash(cfg);
        let changed = true;
        try {
          changed = (await Deno.readTextFile(GATEWAY_CONFIG)) !== cfg;
        } catch { /* none yet */ }
        await Deno.rename(next, GATEWAY_CONFIG);
        // What the edge serves can differ from the files (a reload that didn't happen): compare expiry.
        const serving = await readStatus(runner, listen);
        if (serving) {
          for (const c of certs) {
            if (!used.has(c.name)) continue;
            const live = serving.certificates.find((x) => x.name === c.name);
            if (
              !live ||
              Date.parse(live.notAfter) !==
                Date.parse((await certInfo(c.chain)).notAfter)
            ) filesChanged = true;
          }
        }
        let since: string | undefined;
        if ((await sd.show(GATEWAY_UNIT)).activeState !== "active") {
          await sd.systemctl("start", GATEWAY_UNIT);
        } else if (changed || filesChanged) {
          since = (await readStatus(runner, listen))?.loadedAt;
          await sd.systemctl("reload", GATEWAY_UNIT);
        }
        const st = await awaitConfig(runner, listen, hash, since);
        // Files no route uses any more.
        const keep = new Set(
          [...used].flatMap((n) => [`${n}.crt`, `${n}.key`]),
        );
        for await (const e of Deno.readDir(GATEWAY_CERTS)) {
          if (!keep.has(e.name)) {
            await Deno.remove(`${GATEWAY_CERTS}/${e.name}`);
          }
        }
        const keepCA = new Set(
          a.routes.filter((r) => r.upstreamCA).map((r) => `${r.name}.pem`),
        );
        for await (const e of Deno.readDir(GATEWAY_UPSTREAM_CAS)) {
          if (!keepCA.has(e.name)) {
            await Deno.remove(`${GATEWAY_UPSTREAM_CAS}/${e.name}`);
          }
        }
        ctx.logger.info("{what}: config {hash}, {n} routes, {c} certificates", {
          what: changed
            ? "Reloaded"
            : filesChanged
            ? "Reloaded (certificates changed)"
            : "Unchanged",
          hash,
          n: st.routes.length,
          c: st.certificates.length,
        });
        if (st.restartNeeded) {
          ctx.logger.info(
            "Listen addresses changed since start; run install to restart",
          );
        }
        return await record(ctx, runner, {
          appliedAt: new Date().toISOString(),
        });
      },
    },
    status: {
      description:
        "Record whether the gateway runs, the config it serves, each route's traffic and last error, and certificate expiry",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        requireLinux();
        return await record(ctx, ctx._runner ?? denoRunner);
      },
    },
    disconnect: {
      description:
        "On a host nox manages, take an edge-only machine out of nox: remove nox-gateway, then in a few seconds (so this step can report) nox-bootstrap leave stops and removes the worker. Refused while VMs run here (a hypervisor host leaves through host-remove).",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        requireLinux();
        const runner = ctx._runner ?? denoRunner;
        const running = (await runner.run("systemctl", [
          "list-units",
          "--state=active",
          "--no-legend",
          "--plain",
          "nox-vm@*",
          "vm@*",
        ], { allowFailure: true })).stdout.trim();
        if (running) {
          throw new Error(
            `VMs run here (${
              running.split("\n").map((l) => l.split(" ")[0]).join(", ")
            }); remove it as a host instead`,
          );
        }
        if (!(await pathExists(BOOTSTRAP_BIN))) {
          throw new Error(
            `${BOOTSTRAP_BIN} isn't here; stop nox-worker by hand`,
          );
        }
        const sd = new Systemd(runner);
        await runner.run("systemctl", ["disable", "--now", GATEWAY_UNIT], {
          allowFailure: true,
        });
        if (await sd.removeUnitPath(GATEWAY_UNIT)) await sd.daemonReload();
        await Deno.remove(GATEWAY_ETC, { recursive: true }).catch(() => {});
        await runner.run("userdel", [GATEWAY_USER], { allowFailure: true });
        // Deferred: leaving stops this worker, which would cut this step off mid-run.
        await runner.run("systemd-run", [
          "--unit",
          "nox-bootstrap-leave",
          "--collect",
          "--on-active=10s",
          BOOTSTRAP_BIN,
          "leave",
        ]);
        ctx.logger.info(
          "Removed nox-gateway; nox-bootstrap leave runs in 10 s and the worker stops then",
        );
        return await record(ctx, runner, {
          appliedAt: null,
          installed: false,
          active: false,
        });
      },
    },
    remove: {
      description:
        "Stop and remove nox-gateway from this host: its unit, config, certificates and user (the binary stays with the host's components)",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        requireLinux();
        const runner = ctx._runner ?? denoRunner;
        const sd = new Systemd(runner);
        await runner.run("systemctl", ["disable", "--now", GATEWAY_UNIT], {
          allowFailure: true,
        });
        if (await sd.removeUnitPath(GATEWAY_UNIT)) await sd.daemonReload();
        await Deno.remove(GATEWAY_ETC, { recursive: true }).catch(() => {});
        await runner.run("userdel", [GATEWAY_USER], { allowFailure: true });
        ctx.logger.info("Removed nox-gateway");
        return await record(ctx, runner, { appliedAt: null });
      },
    },
  },
};
