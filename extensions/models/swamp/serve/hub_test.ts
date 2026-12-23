// The serve-hub scenarios, offline: one bubblewrap sandbox, a jump sshd in
// front of a machine sshd, the real behavior through the swamp CLI and the
// pinned @swamp/ssh. See check_hub_install.ts. HUB_SCENARIOS selects some.
// HUB_SERVE=0 skips the sandbox, HUB_SERVE=1 runs it in a fast run
// (SWAMP_TESTS=fast), which otherwise has none; see ../test_plan.ts.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { allNames, type Line, runHubChecks } from "./check_hub_install.ts";
import {
  claimConfig,
  claimUnit,
  dashboardOffPage,
  defaultHubRelease,
  hubSettings,
  newClaimCode,
  normalClaimCode,
  proxyConfig,
  servePathUnit,
  serveUnit,
  serveYaml,
} from "./hub.ts";
import { claimService } from "./claim_service.ts";
import { hubScript } from "./hub_script.ts";
import { jumpProxyCommand } from "../../provider/contract/contract.ts";
import { enabled, filter, has } from "../test_plan.ts";

const only = filter("HUB_SCENARIOS");
const names = !has("serve-hub")
  ? []
  : only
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
  // No schedule runs until the operator turns them on; nothing else changes.
  assertMatch(yaml, /\nschedule: false\n/);
  assertEquals(
    serveYaml(hubSettings.parse({
      ...settings,
      serve: { ...settings.serve, schedule: true },
    })),
    yaml.replace("\nschedule: false\n", "\nschedule: true\n"),
  );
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

const claimed = {
  ...settings,
  serve: {
    ...settings.serve,
    oauth: { claim: { code: { vault: "aster-hub", key: "claim-code" } } },
    dashboard: true,
  },
  secrets: {},
};

Deno.test("serve-hub: claim mode, its units and proxy", () => {
  const s = hubSettings.parse(claimed);
  assertEquals(s.serve.oauth.claim?.windowMinutes, 60);
  assertEquals(s.serve.oauth.claim?.port, 9093);
  // The template, and the claimer's config from it, as the page writes it.
  const template = serveYaml(s);
  assertEquals(template.split('"__CLAIMER__"').length - 1, 2);
  const yaml = serveYaml(s, "alice");
  assertMatch(
    yaml,
    /\n {2}admins: \["alice"\]\n {2}allowed-users: \["alice"\]\n/,
  );
  assertMatch(yaml, /\n {2}allowed-collectives: \[\]\n/);
  assertEquals(template.replaceAll('"__CLAIMER__"', '"alice"'), yaml);
  // The serve waits for the claim; the path unit starts it.
  assertMatch(
    serveUnit(s),
    /\nConditionPathExists=\/var\/lib\/swamp-hub\/claim\/claimed\.json\n/,
  );
  assert(!serveUnit(hubSettings.parse(settings)).includes("Condition"));
  assertMatch(
    servePathUnit(s),
    /\nPathExists=\/var\/lib\/swamp-hub\/claim\/claimed\.json\nUnit=swamp-hub\.service\n/,
  );
  const unit = claimUnit(s);
  assertMatch(unit, /\nUser=swamp-hub\n/);
  assertMatch(
    unit,
    /\nConditionPathExists=!\/var\/lib\/swamp-hub\/claim\/done\n/,
  );
  assertMatch(
    unit,
    /\nExecStart=\/usr\/bin\/python3 -I \/var\/lib\/swamp-hub\/claim\/claim\.py \/var\/lib\/swamp-hub\/claim\/config\.json\n/,
  );
  assertMatch(unit, /\nSupplementaryGroups=systemd-journal\n/);
  // Until the serve answers /ready, everything goes to the claim page.
  const cfg = proxyConfig(s);
  assertMatch(
    cfg,
    /\n {2}acl serve_up nbsrv\(serve\) gt 0\n[^]*\n {2}use_backend claim if !serve_up\n {2}default_backend serve\n/,
  );
  assertMatch(
    cfg,
    /redirect location \/dashboard\/ code 302 if root page html !upgrade serve_up\n/,
  );
  assertMatch(cfg, /\n {2}server serve 127\.0\.0\.1:9091 check inter 2s\n/);
  assertMatch(cfg, /\nbackend claim\n {2}server claim 127\.0\.0\.1:9093\n/);
  // The page's config holds the code's digest only.
  const config = JSON.parse(claimConfig(s, "a".repeat(64), 1000, "w"));
  assertEquals(config.codeSha256, "a".repeat(64));
  assertEquals(config.club, "https://swamp-club.com");
  assertEquals(config.servePort, 9091);
  assert(!("code" in config));
});

Deno.test("serve-hub: claim settings refuse admins, other users, no proxy", () => {
  const oauth = claimed.serve.oauth;
  for (
    const change of [
      { serve: { ...claimed.serve, oauth: { ...oauth, admins: ["x"] } } },
      { serve: { ...claimed.serve, oauth: { ...oauth, allowedUsers: ["x"] } } },
      {
        serve: {
          ...claimed.serve,
          oauth: { ...oauth, allowedCollectives: ["x"] },
        },
      },
      { serve: { ...claimed.serve, oauth: {} } },
      { proxy: undefined },
      {
        serve: {
          ...claimed.serve,
          oauth: { claim: { ...oauth.claim, port: 9091 } },
        },
      },
      {
        serve: {
          ...claimed.serve,
          oauth: { claim: { ...oauth.claim, windowMinutes: 2000 } },
        },
      },
    ]
  ) {
    assert(
      !hubSettings.safeParse({ ...claimed, ...change }).success,
      JSON.stringify(change),
    );
  }
});

Deno.test("serve-hub: claim codes are random, readable and normalised", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const code = newClaimCode();
    assertMatch(
      code,
      /^[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}(-[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}){3}$/,
    );
    seen.add(code);
  }
  assertEquals(seen.size, 200);
  assertEquals(normalClaimCode("abcd efgh-jkmn_pqrs"), "ABCDEFGHJKMNPQRS");
  assertEquals(normalClaimCode("0O1IL"), "");
});

Deno.test("serve-hub: the claim page is valid Python", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(dir + "/claim.py", claimService);
    const out = await new Deno.Command("python3", {
      args: ["-I", "-m", "py_compile", dir + "/claim.py"],
      stderr: "piped",
    }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
  } finally {
    await Deno.remove(dir, { recursive: true });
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
