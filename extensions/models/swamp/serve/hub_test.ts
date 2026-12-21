// The serve-hub scenarios, offline: one bubblewrap sandbox, a jump sshd in
// front of a machine sshd, the real behavior through the swamp CLI and the
// pinned @swamp/ssh. See check_hub_install.ts. HUB_SCENARIOS selects some.
// HUB_SERVE=0 skips the sandbox, HUB_SERVE=1 runs it in a fast run
// (SWAMP_TESTS=fast), which otherwise has none; see ../test_plan.ts.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { allNames, type Line, runHubChecks } from "./check_hub_install.ts";
import {
  dashboardOffPage,
  defaultHubRelease,
  hubSettings,
  proxyConfig,
  serveUnit,
  serveYaml,
} from "./hub.ts";
import { hubScript } from "./hub_script.ts";
import { jumpProxyCommand } from "../../provider/contract/contract.ts";
import { enabled, filter } from "../test_plan.ts";

const only = filter("HUB_SCENARIOS");
const names = only
  ? allNames.filter((name) => only.includes(name))
  : enabled("HUB_SERVE")
  ? allNames
  : [];
let started: ReturnType<typeof runHubChecks> | undefined;
const sandboxed = () => started ??= runHubChecks(names);

for (const name of allNames) {
  Deno.test({
    name: "serve-hub: " + name,
    ignore: !names.includes(name),
    async fn() {
      const run = await sandboxed();
      const line = run.lines.find((l): l is Line =>
        "name" in l && l.name === name
      );
      assert(line, "the scenario did not run:\n" + run.stderr.slice(-3000));
      assert(line.ok, line.error);
    },
  });
}

Deno.test({
  name: "serve-hub: no secret is in swamp's data, logs or output",
  ignore: names.length === 0,
  async fn() {
    const run = await sandboxed();
    assert(
      run.lines.some((l) => "scan" in l),
      "the secret scan did not finish:\n" + run.stderr.slice(-3000),
    );
  },
});

const key =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwoJqEX+UZOwlWOAVLsIOmK7W/7GW6ial4Ob2Xj245I";
const settings = {
  target: {
    address: "hub-01",
    port: 22,
    user: "root",
    hostKey: key,
    hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
    key: { vault: "aster-hub", key: "ssh-key" },
    fleet: "aster-hub",
    host: "hub-01",
  },
  serve: {
    federation: { role: "hub", name: "aster" },
    oauth: { clientId: "c1", admins: ["ehazlett"], allowedUsers: ["ehazlett"] },
    trustedHosts: ["hub.example.com"],
  },
  secrets: {
    clubApiKey: { vault: "aster-hub", key: "club-api-key" },
    oauthClientSecret: { vault: "aster-hub", key: "oauth-client-secret" },
  },
  proxy: { listen: "10.250.0.17", port: 9090, allow: ["10.250.0.18"] },
};

Deno.test("serve-hub: defaults are the pinned release and real paths", () => {
  const s = hubSettings.parse(settings);
  assertEquals(s.release, defaultHubRelease);
  assertMatch(s.release.url, /^https:\/\/artifacts\.swamp-club\.com\/swamp\//);
  assertEquals(s.layout.root, "/var/lib/swamp-hub");
  assertEquals(s.layout.binary, "/usr/local/bin/swamp");
  assertEquals(s.serve.port, 9091);
  assertEquals(s.serve.oauth.provider, "https://swamp-club.com");
});

Deno.test("serve-hub: the serve config, unit and proxy say what was set", () => {
  const s = hubSettings.parse(settings);
  const yaml = serveYaml(s);
  assertMatch(
    yaml,
    /^version: 2\nfederation:\n {2}role: hub\n {2}name: aster\n/,
  );
  assertMatch(yaml, /\n {2}mode: oauth\n/);
  assertMatch(yaml, /\n {2}admins: \["ehazlett"\]\n/);
  assertMatch(yaml, /\ntrust-proxy: true\n/);
  assertMatch(yaml, /\ndispatch-env-allow: \[\]\n/);
  assertMatch(yaml, /\ndashboard: false\n/);
  // Dashboard off: a browser at / and /dashboard gets the 503 page.
  const off = proxyConfig(s);
  assert(!off.includes("redirect"));
  assertMatch(
    off,
    /http-request return status 503 .* if root page html !upgrade or dashboard\n/,
  );
  assertMatch(dashboardOffPage(s), /Hub <code>aster<\/code>/);
  // Dashboard on: a browser at / goes to it; the CLI's WebSocket does not.
  const on = proxyConfig(hubSettings.parse({
    ...settings,
    serve: { ...settings.serve, dashboard: true },
  }));
  assertMatch(
    on,
    /\n {2}http-request redirect location \/dashboard\/ code 302 if root page html !upgrade\n/,
  );
  assert(!on.includes("status 503"));
  assertMatch(
    serveYaml(hubSettings.parse({
      ...settings,
      serve: { ...settings.serve, dashboard: true },
    })),
    /\ndashboard: true\n/,
  );
  assert(!/secret/i.test(yaml.replace("oauth-client-id", "")));
  const unit = serveUnit(s);
  assertMatch(unit, /--host 127\.0\.0\.1 --port 9091\n/);
  assertMatch(unit, /\nUser=swamp-hub\n/);
  assertMatch(
    unit,
    /Environment=SWAMP_OAUTH_CLIENT_SECRET_FILE=\/var\/lib\/swamp-hub\/secrets\/oauth-client-secret/,
  );
  const cfg = proxyConfig(s);
  assertMatch(cfg, /\n {2}bind 10\.250\.0\.17:9090\n/);
  assertMatch(cfg, /\n {2}acl allowed src 10\.250\.0\.18\n/);
  assertMatch(cfg, /\n {2}server serve 127\.0\.0\.1:9091\n/);
});

Deno.test("serve-hub: settings refuse odd values", () => {
  for (
    const change of [
      { serve: { ...settings.serve, trustedHosts: ["a b"] } },
      { proxy: { ...settings.proxy, allow: ["10.0.0.0/8"] } },
      { layout: { root: "/var/lib/../etc" } },
      {
        serve: {
          ...settings.serve,
          oauth: { ...settings.serve.oauth, admins: [] },
        },
      },
    ]
  ) {
    assert(!hubSettings.safeParse({ ...settings, ...change }).success);
  }
});

Deno.test("serve-hub: the remote script is valid sh", async () => {
  const out = await new Deno.Command("sh", {
    args: ["-n", "-c", hubScript],
    stderr: "piped",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  assert(!hubScript.includes("\\${"));
});

Deno.test("contract: the jump ProxyCommand pins the jump host's key", () => {
  const command = jumpProxyCommand({
    address: "jump.example.test",
    port: 22,
    user: "ehazlett",
    hostKey: key,
    hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
    identityFile: "/home/op/.ssh/jump",
  });
  assertMatch(command, /^ssh -F \/dev\/null /);
  assertMatch(
    command,
    / -o 'KnownHostsCommand=\/bin\/echo swamp-jump ssh-ed25519 /,
  );
  assertMatch(command, / -o StrictHostKeyChecking=yes /);
  assertMatch(command, / -o IdentityAgent=none /);
  assertMatch(command, / -o IdentityFile=\/home\/op\/\.ssh\/jump /);
  assertMatch(command, / -W %h:%p jump\.example\.test$/);
});
