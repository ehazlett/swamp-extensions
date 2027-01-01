// A member put behind its sign-in and taken back, against the real member
// helper, with no swamp, no SSH and no HAProxy: those are shims. The real
// swamp in OAuth mode needs a sign-in provider: see README, "A public member".
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { generateKey } from "../../provider/contract/ssh_harness.ts";
import { sshTarget } from "../../provider/contract/contract.ts";
import { execution, observe, service, units } from "./install.ts";
import { memberHelper } from "./member_helper.ts";
import {
  awaitSignIn,
  proxyConfig,
  publishMember,
  type SignIn,
  unpublishMember,
} from "./publish.ts";
import { channel, type Runtime } from "./runtime.ts";
import {
  bytes,
  digest,
  initializeSimulation,
  locked,
  type PublicAccess,
  release,
  scopeOf,
  type Settings,
} from "./state.ts";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const me = text(
  (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
).trim();
const h = (c: string) => c.repeat(64);
const access: PublicAccess = {
  hostname: "bright-river.apps.example.com",
  source: "192.0.2.9",
  admins: ["alice", "bob"],
  collectives: ["example-team"],
};
const APPROVE = "https://club.example.com/device?user_code=ABCD-1234";

const shims: Record<string, string> = {
  // GNU chmod takes -- after the mode; another one takes it for a file.
  chmod: `#!/bin/sh
export PATH=/usr/bin:/bin
[ "$2" = -- ] || exec chmod "$@"
m=$1; shift 2; exec chmod "$m" "$@"
`,
  // GNU stat's three formats the helper uses, where stat is another one.
  stat: `#!/bin/sh
export PATH=/usr/bin:/bin
stat -c %s / >/dev/null 2>&1 && exec stat "$@"
case $2 in
%s) f=%z ;; "%U %a") f="%Su %Lp" ;; "%U %a %h") f="%Su %Lp %l" ;; *) exit 1 ;;
esac
shift 3; exec stat -f "$f" "$@"
`,
  uname: `#!/bin/sh
[ "$1" = -m ] && echo x86_64 || echo Linux
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$RIG/calls"
case $1 in
daemon-reload|disable) exit 0 ;;
is-active) [ -f "$RIG/running" ] ;;
stop) rm -f "$RIG/running" ;;
restart) : > "$RIG/running" ;;
enable) [ "$2" != --now ] || : > "$RIG/running" ;;
show) echo 0123456789abcdef ;;
*) exit 1 ;;
esac
`,
  // The serve answers once its sign-in is approved.
  curl: `#!/bin/sh
[ -f "$RIG/running" ] && [ ! -f "$RIG/waiting" ]
`,
  journalctl: `#!/bin/sh
[ "$1" = _SYSTEMD_INVOCATION_ID=0123456789abcdef ] && cat "$RIG/log"
`,
  "apt-get": `#!/bin/sh
echo "apt-get $*" >> "$RIG/calls"
`,
  // The approval comes, or the code ends, while the helper waits.
  sleep: `#!/bin/sh
[ ! -f "$RIG/approve" ] || rm -f "$RIG/waiting" "$RIG/approve"
[ ! -f "$RIG/expire" ] || rm -f "$RIG/running" "$RIG/expire"
exit 0
`,
  sudo: `#!/bin/sh
[ "$1 $2" = "-n --" ] || exit 1
shift 2; ROOTED=1; export ROOTED; exec "$@"
`,
  id: `#!/bin/sh
[ -z "$ROOTED" ] || { [ "$1" = -u ] && echo 0 || echo root; exit; }
exec /usr/bin/id "$@"
`,
  runuser: `#!/bin/sh
[ "$1 $2 $3" = "-u ${me} --" ] && [ -n "$ROOTED" ] || exit 1
shift 3; exec /usr/bin/env -u ROOTED "$@"
`,
};
/** swamp, as far as the helper asks: grants kept as lines of JSON. */
const swamp = (rig: string) =>
  `#!/bin/sh
case "$*" in
"version --json") printf '{\\n  "version": "${release.version}"\\n}\\n' ;;
"access grant list --json") printf '[%s]\\n' "$(paste -sd, "${rig}/grants")" ;;
"access token list --json") echo '[]' ;;
"access grant create --subject "*)
  [ ! -f "${rig}/running" ] || exit 1
  echo "grant $5 $7 $9" >> "${rig}/calls"
  k=$9; k=\${k%%:*}; [ "$k" != behavior ] || k=model
  printf '{"subject":{"kind":"%s","name":"%s"},"effect":"allow","actions":["%s"],"resource":{"kind":"%s","pattern":"%s"},"state":"active"}\\n' \\
    "\${5%%:*}" "\${5#*:}" "$7" "$k" "\${9#*:}" >> "${rig}/grants" ;;
*) exit 1 ;;
esac
`;

interface Rig {
  dir: string;
  root: string;
  input: Record<string, unknown>;
  base: Settings;
  /** The runtime with these settings beside the member's own. */
  as: (extra: Partial<Settings>) => Runtime;
  flag: (name: string, on?: boolean) => Promise<void>;
  calls: () => Promise<string[]>;
  unit: () => Promise<string>;
}

async function rig(use: (r: Rig) => Promise<void>, extra = {}) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "pub-" }));
  try {
    for (const d of ["bin", "units", "libexec", "rig", "root"]) {
      await Deno.mkdir(dir + "/" + d, { mode: 0o700 });
    }
    for (const [name, source] of Object.entries(shims)) {
      await Deno.writeTextFile(dir + "/bin/" + name, source, { mode: 0o755 });
    }
    const root = dir + "/root";
    const binary = bytes(swamp(dir + "/rig"));
    const { pair } = await generateKey(dir, "key");
    const target = sshTarget.parse({
      address: "192.0.2.10",
      port: 22,
      user: me,
      hostKey: pair.publicKey,
      hostKeyFingerprint: pair.fingerprint,
      key: { vault: "default", key: "member-key" },
      fleet: "members",
      host: "member",
    });
    const layout = {
      root,
      owner: me,
      helper: dir + "/libexec/helper",
      units: dir + "/units",
      sudo: true as const,
    };
    const here = (n: string) => Deno.readFile(new URL(n, import.meta.url));
    const workflow = await here("workflows/serve-smoke.yaml");
    const behavior = await here("measure.ts");
    const expected = {
      planDigest: h("1"),
      providerBinding: h("2"),
      machineId: crypto.randomUUID(),
    };
    const base: Settings = {
      simulated: true,
      expected,
      target,
      layout,
      hub: "http://127.0.0.1:1",
      hubName: "test-hub",
      member: "m1",
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
      serviceRevision: h("5"),
      synthetic: {
        version: release.version,
        archiveSize: 1,
        archive: h("6"),
        binarySize: binary.length,
        binary: await digest(binary),
      },
      ...extra,
    };
    const state = dir + "/serve";
    await initializeSimulation(state, base);
    await locked(state, base, async (j) => {
      for (
        const phase of [
          "installing",
          "client",
          "issuing",
          "staged",
          "configured",
          "started",
          "confirmed",
        ] as const
      ) {
        await j.advance({
          phase,
          ...["staged", "configured", "started", "confirmed"].includes(phase)
            ? { expires: 9e12 }
            : {},
          ...phase === "confirmed" ? { memberId: crypto.randomUUID() } : {},
        });
      }
    });
    await Deno.writeTextFile(layout.helper, memberHelper(layout), {
      mode: 0o700,
    });
    const smoke = "a8268400-ba69-4cb8-9b6f-985f8a536561";
    const files: Record<string, Uint8Array> = {
      ".scope": bytes(await scopeOf(base)),
      "repo/.swamp/serve.yaml": bytes("version: 2\n"),
      ["repo/workflows/workflow-" + smoke + ".yaml"]: workflow,
      "repo/extensions/models/serve/measure.ts": behavior,
      "repo/models/@ehazlett/swamp/measure/serve-measure.yaml": bytes(
        "type: '@ehazlett/swamp/measure'\ntypeVersion: 2026.12.16.1\n" +
          "id: 11111111-1111-4111-8111-111111111111\nname: serve-measure\n" +
          "version: 1\ntags: {}\nglobalArguments: {}\nmethods: {}\n",
      ),
      access: bytes("access"),
      signin: bytes("SWAMP_SIGNIN_TOKEN=x\n"),
    };
    for (const d of ["home", "config", "tmp"]) await Deno.mkdir(root + "/" + d);
    for (const [name, data] of Object.entries(files)) {
      const path = root + "/" + name;
      await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.writeFile(path, data, { mode: 0o600 });
    }
    await Deno.writeFile(root + "/swamp", binary, { mode: 0o700 });
    const unitFile = dir + "/units/swamp-serve.service";
    await Deno.writeTextFile(unitFile, service(layout, execution(base)));
    for (const f of ["running", "waiting", "grants"]) {
      await Deno.writeTextFile(dir + "/rig/" + f, "");
    }
    await Deno.writeTextFile(
      dir + "/rig/log",
      'a line of the serve\n system │ Visit "' + APPROVE +
        '" and verify code: "ABCD-1234"\nanother\n',
    );
    const env = {
      PATH: dir + "/bin:" + Deno.env.get("PATH"),
      RIG: dir + "/rig",
    };
    const runtime: Omit<Runtime, "config"> = {
      dir: state,
      withVerifiedTarget: (_expected, dispatch) => dispatch(),
      sshKey: () => Promise.resolve(pair.privateKey),
      deliverSecret: async (_t, file, data) => {
        await Deno.writeFile(file.path, data, { mode: 0o600 });
      },
      sources: {
        secret: (name: string) => Promise.resolve(bytes("new-" + name)),
      } as unknown as Runtime["sources"],
      remote: {
        verify: () => Promise.resolve(),
        exec: async (_t, argv) => {
          const out = await new Deno.Command("/usr/bin/env", {
            args: ["sudo", "-n", "--", ...argv],
            env,
          }).output();
          if (!out.success) {
            throw new Error(argv.slice(2).join(" ") + ": " + text(out.stdout));
          }
          return text(out.stdout);
        },
        copy: () => Promise.reject(new Error("no copy with sudo")),
      },
    };
    await use({
      dir,
      root,
      base,
      input: { ...expected, target },
      as: (more) => ({ ...runtime, config: { ...base, ...more } }),
      flag: async (name, on = true) => {
        if (on) await Deno.writeTextFile(dir + "/rig/" + name, "");
        else await Deno.remove(dir + "/rig/" + name);
      },
      calls: async () => {
        const path = dir + "/rig/calls";
        const all = await Deno.readTextFile(path).catch(() => "");
        await Deno.writeTextFile(path, "");
        return all.split("\n").filter((c) =>
          c && !/^systemctl (is-active|show)/.test(c)
        );
      },
      unit: () => Deno.readTextFile(unitFile),
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const names = async (dir: string) =>
  (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();

Deno.test("a member goes public: it asks for one approval, and then only runs", () =>
  rig(async (r) => {
    const open = r.as({ public: access });
    const waiting: SignIn = {
      state: "waiting",
      url: APPROVE,
      code: "ABCD-1234",
    };
    assertEquals(await publishMember(r.input, open), waiting);
    const calls = await r.calls();
    // The grants while it is stopped, then everything in place, then started.
    assertEquals(calls.filter((c) => !c.startsWith("apt-get")), [
      "systemctl stop swamp-serve.service",
      "grant user:serve-admin admin access:*",
      "grant collective:example-team read workflow:*",
      "grant collective:example-team read behavior:*",
      "grant collective:example-team read data:*",
      ...calls.some((c) => c.startsWith("apt-get"))
        ? ["systemctl disable --now haproxy.service"]
        : [],
      "systemctl daemon-reload",
      "systemctl enable swamp-serve-proxy.service",
      "systemctl enable --now swamp-serve.service",
    ]);
    const unit = await r.unit();
    assert(unit.includes(
      " --host 127.0.0.1 --trusted-hosts bright-river.apps.example.com" +
        " --port 9443 --auth-mode oauth --admins alice,bob" +
        " --allowed-users alice,bob --allowed-collectives example-team" +
        " --trust-proxy --dashboard ",
    ));
    // swamp reads a collective key's scopes only when the key is set.
    assert(unit.includes("SWAMP_API_KEY_FILE") && !unit.includes("auth.json"));
    // The key the Hub has now came with it.
    const held = (name: string) => Deno.readTextFile(r.root + "/" + name);
    assertEquals(await held("club"), "new-club");
    assertEquals(await held("signin"), "SWAMP_SIGNIN_TOKEN=new-signin\n");
    assertEquals(await names(r.dir + "/units"), [
      "swamp-serve-proxy.cfg",
      "swamp-serve-proxy.service",
      "swamp-serve.service",
    ]);
    // Again, still waiting: the same code, and nothing restarts.
    assertEquals(await publishMember(r.input, open), waiting);
    assertEquals(await awaitSignIn(r.input, open), waiting);
    assertEquals(await r.calls(), []);
    await r.flag("approve");
    assertEquals(await awaitSignIn(r.input, open), { state: "ready" });
    assertEquals(await publishMember(r.input, open), { state: "ready" });
    assertEquals(await r.calls(), []);
  }));

Deno.test("a code nobody approved ends, and the member goes back to what it was", () =>
  rig(async (r) => {
    const before = await r.unit();
    await publishMember(r.input, r.as({ public: access }));
    await r.flag("expire");
    assertEquals(await awaitSignIn(r.input, r.as({ public: access })), {
      state: "stopped",
      why: "unknown",
    });
    await r.flag("waiting", false);
    const closed = r.as({ publicBefore: [access] });
    await r.calls();
    await unpublishMember(r.input, closed);
    assertEquals(await r.unit(), before);
    assertEquals(await names(r.dir + "/units"), ["swamp-serve.service"]);
    const calls = await r.calls();
    assertEquals(calls[0], "systemctl disable --now swamp-serve-proxy.service");
    assertEquals(calls.at(-1), "systemctl enable --now swamp-serve.service");
    // Again: nothing to do. And public once more, without a second grant.
    await unpublishMember(r.input, closed);
    assertEquals(await r.calls(), []);
    assertEquals(
      (await publishMember(r.input, r.as({ public: access }))).state,
      "ready",
    );
    assert(!(await r.calls()).some((c) => c.startsWith("grant")));
  }));

// A private serve runs with `--admins user:serve-admin`, and swamp keeps that
// as a grant of its own, which it revokes when the public one starts.
Deno.test("the serve's admin token gets a grant that outlasts going public", () =>
  rig(async (r) => {
    await r.flag("waiting", false);
    const grant = (source: string) =>
      JSON.stringify({
        subject: { kind: "user", name: "serve-admin" },
        effect: "allow",
        actions: ["admin"],
        resource: { kind: "access", pattern: "*" },
        state: "active",
        source,
      }) + "\n";
    const wanted = "grant user:serve-admin admin access:*";
    for (
      const [source, made] of [["config", true], ["method", false]] as const
    ) {
      await unpublishMember(r.input, r.as({ publicBefore: [access] }));
      await Deno.writeTextFile(r.dir + "/rig/grants", grant(source));
      await r.calls();
      await publishMember(r.input, r.as({ public: access }));
      assertEquals((await r.calls()).includes(wanted), made, source);
    }
  }));

Deno.test("a serve that stopped says why in a word, and never its log", () =>
  rig(async (r) => {
    const open = r.as({ public: access });
    await publishMember(r.input, open);
    await r.flag("running", false);
    for (
      const [line, why] of [
        ['Error: X is missing the "oauth:manage" scope required', "key-scope"],
        ["Error: Your collective token lacks the serve:* scope.", "key-scope"],
        ["Error: Failed to resolve admin 'alice': not found", "people"],
        ["Error: swamp needs a swamp-club.com account", "not-signed-in"],
        ["Error: secret-looking-value", "unknown"],
      ] as const
    ) {
      await Deno.writeTextFile(r.dir + "/rig/log", "a line\n" + line + "\n");
      assertEquals(await awaitSignIn(r.input, open), {
        state: "stopped",
        why,
      });
    }
  }));

Deno.test("a member made public by 2026.12.30.1 is known, and gets the unit of now", () =>
  rig(async (r) => {
    await r.flag("waiting", false);
    const open = r.as({ public: access });
    await publishMember(r.input, open);
    const now = await r.unit();
    const then = service(r.base.layout, execution(open.config), true);
    assert(!then.includes("SWAMP_API_KEY_FILE") && then.includes("auth.json"));
    await Deno.writeTextFile(r.dir + "/units/swamp-serve.service", then);
    assertEquals(await publishMember(r.input, open), { state: "ready" });
    assertEquals(await r.unit(), now);
  }));

Deno.test("a public member without its proxy gets it back", () =>
  rig(async (r) => {
    await r.flag("waiting", false);
    const open = r.as({ public: access });
    await publishMember(r.input, open);
    await Deno.remove(r.dir + "/units/swamp-serve-proxy.service");
    await r.calls();
    assertEquals(await publishMember(r.input, open), { state: "ready" });
    assertEquals((await names(r.dir + "/units")).length, 3);
  }));

Deno.test("other people may be let in: the unit it had is known by publicBefore", () =>
  rig(async (r) => {
    await r.flag("waiting", false);
    await publishMember(r.input, r.as({ public: access }));
    const next = { ...access, admins: ["carol"], collectives: [] };
    await assertRejects(() => publishMember(r.input, r.as({ public: next })));
    await publishMember(
      r.input,
      r.as({ public: next, publicBefore: [access] }),
    );
    const unit = await r.unit();
    assert(
      unit.includes(" --admins carol --allowed-users carol --trust-proxy"),
    );
  }));

Deno.test("a public member with workers still says where they reach it", () =>
  rig(async (r) => {
    await r.flag("waiting", false);
    const open = r.as({ public: access });
    await publishMember(r.input, open);
    assert((await r.unit()).includes(
      "--host 0.0.0.0 --trusted-hosts 192.0.2.10,bright-river.apps.example.com ",
    ));
    const c = await channel(open, open.config, await scopeOf(open.config));
    assertEquals((await observe(c)).listen, "192.0.2.10");
  }, { listen: "192.0.2.10" }));

Deno.test("a member that is not public has the unit and scope it always had", async () => {
  await rig(async (r) => {
    const unit = service(r.base.layout, execution(r.base));
    assert(!/oauth|dashboard|journal|proxy/.test(unit));
    assert((await units(r.base, null)).includes(await digest(bytes(unit))));
    assertEquals(
      await scopeOf({ ...r.base, public: access, publicBefore: [access] }),
      await scopeOf(r.base),
    );
  });
});

Deno.test("the proxy lets in one machine, for one name, and checks the serve", () => {
  const text = proxyConfig(
    { root: "/var/lib/swamp-serve", owner: "swamp", helper: "/h" },
    access,
  );
  assert(text.includes("reject if !{ src 192.0.2.9 }"));
  assert(text.includes(
    "deny unless { req.hdr(host),field(1,:) -i bright-river.apps.example.com }",
  ));
  assert(text.includes("ssl verify required ca-file /var/lib/swamp-serve/ca "));
  assert(!/verify none/.test(text));
});
