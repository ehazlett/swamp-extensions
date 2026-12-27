import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import type { Runner } from "../../_lib/host/exec.ts";
import {
  acceptedConfig,
  binaryRoute,
  configHash,
  type EdgeTheme,
  type GatewayRoute,
  GatewayStatusSchema,
  renderConfig,
  renderUnit,
  RouteSchema,
  themeFor,
  ThemeSchema,
  unitRunsSame,
  usedCertificates,
} from "./gateway.ts";
import {
  behavior as routes,
  renameRoute,
  setRoute,
} from "../gateway-routes.ts";
import { behavior as edge } from "../gateway.ts";

const ui: GatewayRoute = RouteSchema.parse({
  name: "ui",
  hosts: ["nox.example.test"],
  kind: "http",
  upstream: "https://10.0.0.5:7444/",
  certificate: "ui",
  upstreamCA: "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n",
  upstreamServerName: "upstream.example.com",
  system: true,
});
const old: GatewayRoute = RouteSchema.parse({
  name: "old",
  hosts: ["*.old.test"],
  kind: "passthrough",
  upstream: "10.0.0.9:443",
  httpUpstream: "10.0.0.9:80",
  system: true,
});

Deno.test("route checks", () => {
  assertThrows(
    () =>
      RouteSchema.parse({
        name: "a",
        hosts: ["a.test"],
        kind: "http",
        upstream: "https://x:1",
      }),
    Error,
    "certificate",
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["a.test"],
      kind: "passthrough",
      upstream: "x:1",
      certificate: "c",
    })
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["A.test"],
      kind: "passthrough",
      upstream: "x:1",
    })
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["a.test"],
      kind: "http",
      upstream: "https://x:1/path",
      certificate: "c",
    })
  );
});

Deno.test("config: files by name, sorted, only used certificates", async () => {
  const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
  const certs = [{ name: "ui", chain: "C", key: "K" }, {
    name: "unused",
    chain: "C",
    key: "K",
  }];
  const text = renderConfig(listen, [ui, old], certs);
  const cfg = JSON.parse(text);
  assertEquals(cfg.certificates, [{
    name: "ui",
    certFile: "/etc/nox/gateway/certs/ui.crt",
    keyFile: "/etc/nox/gateway/certs/ui.key",
  }]);
  assertEquals(cfg.routes.map((r: { name: string }) => r.name), ["old", "ui"]);
  assertEquals(cfg.routes[1].upstream, "https://10.0.0.5:7444");
  assertEquals(cfg.routes[1].upstreamCA, "/etc/nox/gateway/upstream-ca/ui.pem");
  assertEquals(cfg.routes[0].httpUpstream, "10.0.0.9:80");
  assert(
    !("system" in cfg.routes[0]),
    "swamp-only fields stay out of the gateway's config",
  );
  assertEquals(usedCertificates([ui, old]), ["ui"]);
  assertThrows(() => renderConfig(listen, [ui], []), Error, "isn't issued");
  assertEquals((await configHash(text)).length, 16);
});

Deno.test("route table: replace by name, refuse a host another route has", () => {
  let t = setRoute([], ui);
  t = setRoute(t, old);
  assertEquals(t.map((r) => r.name), ["old", "ui"]);
  t = setRoute(t, { ...ui, upstream: "https://10.0.0.6:7444" });
  assertEquals(
    t.find((r) => r.name === "ui")?.upstream,
    "https://10.0.0.6:7444",
  );
  assertThrows(
    () => setRoute(t, { ...old, name: "other", hosts: ["nox.example.test"] }),
    Error,
    "already routed by ui",
  );
});

Deno.test("renameRoute: the route and its custom hostnames move to the new name and upstream together", () => {
  const lb = {
    name: "lb-shop",
    hosts: ["shop.a.example"],
    kind: "http" as const,
    upstream: "http://10.250.0.5:80",
    certificate: "wild-a-example",
    system: false,
  };
  const kid = {
    name: "h-www-shop-com",
    hosts: ["www.shop.com"],
    kind: "http" as const,
    upstream: "http://10.250.0.5:80",
    certificate: "h-www-shop-com",
    system: false,
    parent: "lb-shop",
  };
  const other = {
    name: "ui",
    hosts: ["ui.a.example"],
    kind: "http" as const,
    upstream: "https://10.0.0.1:7444",
    certificate: "ui",
    system: true,
  };
  const t = renameRoute(
    [lb, kid, other],
    "lb-shop",
    "lb-store",
    "http://10.250.0.9:80",
  );
  assertEquals(t.map((r) => r.name), ["h-www-shop-com", "lb-store", "ui"]);
  assertEquals(
    t.find((r) => r.name === "lb-store")!.upstream,
    "http://10.250.0.9:80",
  );
  assertEquals(t.find((r) => r.name === "lb-store")!.hosts, ["shop.a.example"]);
  assertEquals(t.find((r) => r.name === "h-www-shop-com")!.parent, "lb-store");
  assertEquals(
    t.find((r) => r.name === "h-www-shop-com")!.upstream,
    "http://10.250.0.9:80",
  );
  assertEquals(
    t.find((r) => r.name === "ui")!.upstream,
    "https://10.0.0.1:7444",
  );
  assertThrows(
    () => renameRoute([lb, other], "lb-shop", "ui", "x"),
    Error,
    "exists",
  );
  assertThrows(
    () => renameRoute([other], "lb-shop", "lb-store", "x"),
    Error,
    "no route",
  );
});

Deno.test("renderConfig: the SSH jump host only when it's on (old gateways refuse the field)", () => {
  const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
  const ssh = {
    enabled: true,
    listen: "auto",
    users: [{ name: "bob", keys: ["ssh-ed25519 AAAA b"] }, {
      name: "alice",
      keys: ["ssh-ed25519 AAAA a"],
    }],
    targets: [{ name: "web", network: "lab", address: "10.250.0.2" }],
  };
  const on = JSON.parse(renderConfig(listen, [], [], null, ssh));
  assertEquals(on.ssh.listen, "auto");
  assertEquals(on.ssh.hostKey, "/etc/nox/gateway/ssh_host_key");
  assertEquals(on.ssh.users.map((u: { name: string }) => u.name), [
    "alice",
    "bob",
  ]);
  assertEquals(
    JSON.parse(renderConfig(listen, [], [], null, { ...ssh, enabled: false }))
      .ssh,
    undefined,
  );
  assertEquals(JSON.parse(renderConfig(listen, [], [])).ssh, undefined);
});

Deno.test("binaryRoute: a chosen source means the release; nox hosts keep nox otherwise; others the release", () => {
  const r = (sourceChosen: boolean, bootstrap: boolean, agent: boolean) =>
    binaryRoute({ sourceChosen, bootstrap, agent });
  assertEquals(r(false, false, false), "release");
  assertEquals(r(false, true, true), "bootstrap");
  assertEquals(r(false, false, true), "agent");
  assertEquals(r(true, true, true), "release");
});

Deno.test("renderUnit: runs the binary it is given", () => {
  const unit = renderUnit("/opt/vm/nox-gateway/nox-gateway");
  assert(unit.includes("ExecStart=/opt/vm/nox-gateway/nox-gateway run"));
  assert(unit.includes("ExecStartPre=/opt/vm/nox-gateway/nox-gateway check"));
});

Deno.test("unitRunsSame: a label-only change (comments, Description=) needs no restart", () => {
  const unit = renderUnit("/opt/vm/nox-gateway/nox-gateway");
  assert(unit.startsWith("# Managed by @ehazlett/gateway"));
  const old = unit
    .replace(
      "# Managed by @ehazlett/gateway (gateway install).",
      "# Managed by @ehazlett/nox (gateway install).",
    )
    .replace(
      "Description=nox-gateway (edge, @ehazlett/gateway)",
      "Description=nox gateway (edge)",
    );
  assert(old !== unit);
  assert(unitRunsSame(old, unit));
  assert(!unitRunsSame(unit, renderUnit("/opt/other/nox-gateway")));
});

// ---- the error page's theme

const DARK = {
  "surface-0": "#101418",
  "surface-1": "#181d23",
  "line": "#2c333b",
  "fg": "#e8edf2",
  "fg-dim": "#c2cad3",
  "fg-faint": "#8c96a1",
};
const LIGHT = { ...DARK, "surface-0": "#fafafa", "fg": "#1c2024" };
const LISTEN = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
const themed = (theme?: EdgeTheme | null) =>
  renderConfig(
    LISTEN,
    [old],
    [],
    "10.0.0.5:8089",
    { enabled: true, listen: "auto", users: [], targets: [] },
    [],
    [],
    theme,
  );

Deno.test("theme: one or both variants, each exactly the page's six colors as #rrggbb", () => {
  for (
    const t of [{ dark: DARK }, { light: LIGHT }, { dark: DARK, light: LIGHT }]
  ) {
    assertEquals(ThemeSchema.parse(t), t);
  }
  const { fg: _, ...missing } = DARK;
  for (
    const bad of [
      {},
      { dark: missing },
      { dark: { ...DARK, primary: "#112233" } },
      { dark: { ...DARK, fg: "red" } },
      { dark: { ...DARK, fg: "#E8EDF2" } },
      { dark: { ...DARK, fg: "#fff" } },
      { dark: DARK, light: null },
      { dark: DARK, dim: LIGHT },
    ]
  ) assert(!ThemeSchema.safeParse(bad).success, JSON.stringify(bad));
});

Deno.test("theme: without one the config is byte for byte what it was; with one only that is added", () => {
  const plain = renderConfig(LISTEN, [old], [], "10.0.0.5:8089", {
    enabled: true,
    listen: "auto",
    users: [],
    targets: [],
  });
  assertEquals(themed(), plain);
  assertEquals(themed(null), plain);
  const { theme, ...rest } = JSON.parse(themed({ dark: DARK }));
  assertEquals(theme, { dark: DARK });
  assertEquals(rest, JSON.parse(plain));
});

Deno.test("theme: only for a running nox-gateway that has the feature, or when none runs; never an error", () => {
  const t = { dark: DARK, light: LIGHT };
  assertEquals(themeFor(t, { features: ["access", "theme"] }), { theme: t });
  assertEquals(themeFor(t, null), { theme: t });
  for (const none of [null, undefined]) {
    assertEquals(themeFor(none, "unknown"), { theme: null });
  }
  for (
    const [given, running, why] of [
      // An upgrade it refused: the binary on disk is newer than what runs.
      [t, { features: ["access"] }, "too old"],
      [t, {}, "too old"],
      [t, "unknown", "doesn't say"],
      [{ dark: { fg: "red" } }, { features: ["theme"] }, "can't be read"],
      ["blue", null, "can't be read"],
    ] as [unknown, Parameters<typeof themeFor>[1], string][]
  ) {
    const r = themeFor(given, running);
    assertEquals(r.theme, null);
    assert(r.leftOut?.includes(why), r.leftOut);
  }
  // apply takes whatever is stored, so that a bad theme can't stop it.
  const args = edge.methods.apply.arguments;
  assertEquals(args.parse({ theme: "blue" }).theme, "blue");
  assertEquals(args.parse({}).theme, undefined);
});

/** nox-gateway's `check`: refuses these fields, as one that doesn't know them does. */
function checker(...unknown: string[]) {
  const checked: string[] = [];
  const runner: Runner = {
    async run(_cmd, args) {
      assertEquals(args.slice(0, 2), ["check", "--config"]);
      const text = await Deno.readTextFile(args[2]);
      checked.push(text);
      const f = unknown.find((k) => k in JSON.parse(text));
      return f
        ? { code: 1, stdout: "", stderr: `json: unknown field "${f}"\n` }
        : { code: 0, stdout: "ok\n", stderr: "" };
    },
  };
  return { runner, checked };
}

Deno.test("theme: a config refused with it is given without it, and said so; one refused anyway fails as before", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/config.json.next`;
    const [withIt, without] = [themed({ dark: DARK }), themed()];
    const run = async (runner: Runner, configs: string[]) => {
      const said: string[] = [];
      const cfg = await acceptedConfig(
        runner,
        "nox-gateway",
        path,
        configs,
        (p, text) => Deno.writeTextFile(p, text),
        (why) => said.push(why),
      );
      assertEquals(await Deno.readTextFile(path), cfg, "what is left there");
      return { cfg, said };
    };
    const knows = checker();
    assertEquals(await run(knows.runner, [withIt, without]), {
      cfg: withIt,
      said: [],
    });
    assertEquals(knows.checked, [withIt]);
    const older = checker("theme");
    assertEquals(await run(older.runner, [withIt, without]), {
      cfg: without,
      said: ['json: unknown field "theme"'],
    });
    assertEquals(older.checked, [withIt, without]);
    for (const configs of [[withIt, without], [without]]) {
      await assertRejects(
        () => run(checker("theme", "ssh").runner, configs),
        Error,
        'nox-gateway refused the config (still serving the old one): json: unknown field "ssh"',
      );
      await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("theme: the edge's record keeps the one it serves", () => {
  const st = {
    version: "1",
    role: "edge",
    config: "x",
    loadedAt: "",
    restartNeeded: false,
    features: ["access", "theme"],
    certificates: [],
    routes: [],
    theme: { light: LIGHT },
  };
  assertEquals(GatewayStatusSchema.parse(st).theme, { light: LIGHT });
});

Deno.test("theme method: stores the colors, or null, and writes nothing when nothing changed", async () => {
  let rec: Record<string, unknown> | null = null;
  let writes = 0;
  const m = routes.methods.theme;
  const set = async (args: unknown) => {
    await m.execute(m.arguments.parse(args), {
      logger: { info() {} },
      readResource: () => Promise.resolve(rec),
      writeResource: (spec, name, d) => {
        assertEquals([spec, name], ["theme", "theme"]);
        writes++;
        rec = d;
        return Promise.resolve({ name });
      },
    });
    return [rec?.theme, writes];
  };
  const both = { dark: DARK, light: LIGHT };
  const reordered = Object.fromEntries(Object.entries(DARK).reverse());
  assertEquals(await set({ theme: both }), [both, 1]);
  assertEquals(await set({ theme: { light: LIGHT, dark: reordered } }), [
    both,
    1,
  ]);
  assertEquals(await set({ theme: { dark: DARK } }), [{ dark: DARK }, 2]);
  assertEquals(await set({ theme: null }), [null, 3]);
  assertEquals(await set({}), [null, 3]);
  assertThrows(() => m.arguments.parse({ theme: { dark: { fg: "red" } } }));
});

Deno.test("gateway-theme stores the theme, then pushes; every gateway-apply hands the edges the stored one", async () => {
  type Step = {
    task: Record<string, unknown> & { inputs: Record<string, string> };
  };
  type Wf = {
    inputs: { properties: Record<string, object>; required?: string[] };
    jobs: { name: string; dependsOn?: unknown; steps: Step[] }[];
  };
  const read = async (f: string) =>
    parse(
      await Deno.readTextFile(
        new URL(`../workflows/${f}.yaml`, import.meta.url),
      ),
    ) as Wf;
  const wf = await read("gateway-theme");
  const [set, apply] = wf.jobs.map((j) => j.steps[0].task);
  assertEquals([set.behaviorName, set.methodName], ["gateway-routes", "theme"]);
  // No default, and not required: left out is null, the page's own colors.
  assert(!("default" in wf.inputs.properties.theme) && !wf.inputs.required);
  assertEquals(set.inputs.theme, "${{ inputs.?theme.orValue(null) }}");
  assertEquals(wf.jobs[1].dependsOn, [{
    job: "theme",
    condition: { type: "succeeded" },
  }]);
  assertEquals(apply.workflowIdOrName, "@ehazlett/gateway/gateway-apply");
  assertEquals(
    (await read("gateway-apply")).jobs.at(-1)!.steps[0].task.inputs.theme,
    '${{ data.latest("gateway-routes", "theme").?attributes.?theme.orValue(null) }}',
  );
});
