// Stateful test boundaries. Nothing here is used to make bootstrap decisions.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  bootstrap,
  boundMember,
  guestGuard,
  initializeSimulation,
  model,
  release,
  type Runtime,
  serveModel,
  Unavailable,
} from "./serve.ts";
import { bytes, check, digest } from "./state.ts";
import { pieces } from "./install.ts";

const now = Date.UTC(2026, 11, 16, 12);
const iso = (t = now) => new Date(t).toISOString();
const pin = release.version;
const unique = () => crypto.randomUUID();
const archive = bytes("compressed test payload");
const binary = bytes("simulated executable");
const workflow = bytes("workflow: aster-smoke");
const behavior = bytes("aster-measure");
const zero = "0".repeat(64);
const member = "demo";
const hub = "http://127.0.0.1:18081";

class Lab {
  readonly expected = {
    planDigest: "1".repeat(64),
    providerBinding: "2".repeat(64),
    machineId: unique(),
  };
  readonly secrets = new Map(
    ["join", "club", "signin", "access", "cert", "ca", "key"].map(
      (n) => [n, unique()],
    ),
  );
  readonly files = new Map<string, Uint8Array>();
  readonly logs: string[] = [];
  readonly calls: string[] = [];
  readonly grants: string[] = [];
  readonly guest = {
    arch: "x86_64",
    os: "linux",
    scope: null as string | null,
    binary: null as string | null,
    version: null as string | null,
    repo: false,
    workflow: null as string | null,
    behavior: null as string | null,
    service: null as string | null,
    client: "absent",
    token: false,
    configuredHub: null as string | null,
    running: false,
    link: "unjoined",
  };
  readonly instance = unique();
  readonly mid = unique();
  readonly started = iso(now - 180000);
  readonly link = {
    state: "joined",
    memberName: member,
    hubName: "test-hub",
    hubUrl: hub,
    configuredHubUrl: hub,
    memberId: this.mid,
    instances: [{
      instanceId: this.instance,
      startedAt: this.started,
      stoppedAt: null,
      result: "ok",
      lastSuccessAt: iso(),
    }],
  };
  readonly record = {
    name: member,
    memberId: this.mid,
    status: "online",
    role: "member",
    fingerprint: {
      swampVersion: pin,
      tls: true,
      remoteOnly: false,
      workers: { total: 0 },
      authMode: "token",
    },
    live: {
      instances: [{
        instanceId: this.instance,
        lastSeenAt: iso(),
        runtime: { startedAt: this.started, ready: true },
      }],
    },
  };
  accepted = false;
  issued = false;
  down = false;
  hubClock = now;
  drop = "";
  loseExchange = false;
  nativeJoin: string | null = null;
  badOwner = "";
  badReceipt = "";
  badExec: Record<string, unknown> = {};
  redirect = false;
  stalled = false;
  claim = true;
  active = false;
  onCall: (op: string) => void = () => {};
  alterProbe: (r: Record<string, unknown>) => void = () => {};
  rig!: Runtime;
  count(op: string) {
    return this.calls.filter((x) => x === op).length;
  }
  call(op: string) {
    check(this.active);
    this.calls.push(op);
    this.onCall(op);
  }
  fail(op: string) {
    if (this.drop === op) {
      this.drop = "";
      throw new Error(this.secrets.get("club"));
    }
  }
  secret(name: string) {
    return bytes(this.secrets.get(name)!);
  }
  async exec(scope: string, op: string, a: string[]) {
    const g = this.guest;
    const f = this.files;
    const value = (name: string) =>
      new TextDecoder().decode(f.get(name) ?? new Uint8Array());
    if (op !== "inspect" && op !== "prepare") check(g.scope === scope);
    switch (op) {
      case "inspect":
        return { ...g };
      case "prepare":
        check(!g.scope && a.join(" ") === "aster 0700");
        g.scope = scope;
        break;
      case "stat": {
        const name = a[0].split("/").at(-1)!;
        check(f.has(name));
        return {
          owner: this.badOwner === name ? "other" : "aster",
          scope,
          regular: true,
          mode: "0600",
          links: 1,
          parentOwner: "aster",
          parentMode: "0700",
        };
      }
      case "assemble": {
        const data = bytes(
          a.map((path) => value(path.split("/").at(-1)!)).join(""),
        );
        return { size: data.length, sha256: await digest(data) };
      }
      case "extract":
        check(a[0] === "tar" && a.at(-1) === "swamp");
        return { size: binary.length, sha256: await digest(binary) };
      case "version":
        return "swamp " + pin;
      case "activate":
        check(a[0] === await digest(binary));
        g.binary = a[0];
        g.version = pin;
        break;
      case "repo":
        check(!g.repo && g.binary);
        g.repo = true;
        break;
      case "install": {
        const name = a[0];
        check(
          g.repo && (name === "workflow" || name === "behavior") &&
            a[1] === await digest(f.get(name)!),
        );
        g[name] = a[1];
        break;
      }
      case "configure": {
        check(a[0] === "version: 2" && a[2] === await digest(f.get("unit")!));
        const unit = value("unit");
        check(
          [
            "User=aster",
            "--auth-mode token",
            "--cert-file",
            "--key-file",
            "--ca-cert",
            "SWAMP_API_KEY_FILE=",
            "EnvironmentFile=",
          ].every((x) => unit.includes(x)) && !unit.includes("remote-only"),
        );
        check(
          value("signin") ===
            "SWAMP_SIGNIN_TOKEN=" + this.secrets.get("signin") + "\n",
        );
        for (const name of ["key", "ca", "cert", "club"]) {
          check(value(name) === this.secrets.get(name));
        }
        this.logs.push(unit);
        g.service = a[2];
        break;
      }
      case "access":
        return {
          grants: this.grants,
          client: g.client,
          principal: g.client === "absent" ? null : "user:aster-probe",
          valid: g.client !== "absent",
          scope,
        };
      case "grant":
        check(a[5] === "user:aster-probe");
        this.grants.push(a[7] + " " + a[9]);
        break;
      case "mint":
        check(g.client === "absent" && a.at(-1) === "user:aster-probe");
        g.client = "minted";
        break;
      case "deliver":
        check(g.client === "minted" && a.includes("reveal"));
        f.set("access", this.secret("access"));
        g.client = "installed";
        break;
      case "join":
        check(
          !g.running && !g.configuredHub && g.service && g.token &&
            a.join(" ") ===
              "swamp serve hub join " + hub +
                " --token-file /var/lib/aster-member/join",
        );
        g.configuredHub = hub;
        break;
      case "start":
        check(
          g.configuredHub === hub &&
            a.join(" ") === "systemctl enable --now aster-member.service",
        );
        g.running = true;
        if (g.link !== "joined") {
          check(value("join") === this.secrets.get("join") && this.issued);
          this.nativeJoin ??= unique();
          this.accepted = true;
          g.link = this.loseExchange ? "joining" : "joined";
        }
        break;
      case "probe": {
        check(
          g.running && g.client === "installed" &&
            value("access") === this.secrets.get("access") &&
            this.grants.includes("read access:swamp/federation"),
        );
        check(
          a.includes("--token-file") && a.includes("--ca-cert") &&
            a.includes("https://127.0.0.1:9443"),
        );
        const probe = {
          ready: true,
          tls: true,
          authenticated: true,
          version: g.version,
          instanceId: this.instance,
          startedAt: this.started,
          link: {
            ...this.link,
            state: g.link === "joined" ? this.link.state : g.link,
          },
        };
        this.alterProbe(probe);
        return probe;
      }
      case "remove-join":
        check(g.token && this.accepted);
        f.delete("join");
        g.token = false;
        break;
      case "member":
        return { method: a.at(-1) };
      case "measure":
        return { digest: zero };
      default:
        throw new Error("unexpected helper verb");
    }
    return { ok: true };
  }
  async handle(req: Request) {
    const url = new URL(req.url);
    const headers = { "x-aster-machine": this.expected.machineId };
    this.logs.push(req.url, JSON.stringify(Object.fromEntries(req.headers)));
    check(req.headers.get("x-aster-machine") === this.expected.machineId);
    if (this.redirect) return Response.redirect(url.origin + "/sink");
    if (this.stalled) {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes("{"));
          },
        }),
        { headers },
      );
    }
    let result: unknown;
    if (req.method === "PUT") {
      check(url.pathname === "/api/v1/vms/demo/files");
      const data = new Uint8Array(await req.arrayBuffer());
      if (data.length > 64 * 1024 * 1024) {
        return new Response(null, { status: 413 });
      }
      check(
        url.searchParams.get("mode") === "0600" &&
          url.searchParams.get("owner") === "aster",
      );
      const path = url.searchParams.get("path")!;
      check(path.startsWith("/var/lib/aster-member/"));
      const name = path.split("/").at(-1)!;
      this.call("put:" + name);
      this.files.set(name, data);
      if (name === "join") this.guest.token = true;
      this.fail("put:" + name);
      result = {
        path,
        size: data.length,
        mode: "0600",
        sha256: this.badReceipt === name ? zero : await digest(data),
      };
    } else {
      check(req.method === "POST" && url.pathname === "/api/v1/vms/demo/exec");
      const input = await req.json();
      this.logs.push(JSON.stringify(input));
      const [helper, scope, op, ...args] = input.argv;
      check(
        helper === "/usr/local/libexec/aster-guest" && input.user === "root" &&
          !input.env && !input.command,
      );
      this.call(op);
      const reply = await this.exec(scope, op, args);
      this.fail(op);
      result = {
        exitCode: 0,
        error: null,
        timedOut: false,
        signal: null,
        truncated: { stdout: false, stderr: false },
        stdout: JSON.stringify(reply),
        stderr: "",
        ...this.badExec,
      };
    }
    if (!Object.keys(this.badExec).length) {
      this.logs.push(JSON.stringify(result));
    }
    return Response.json(result, { headers });
  }
  async setup(dir: string, origin: string) {
    const config = {
      simulated: true as const,
      expected: this.expected,
      nox: origin,
      vmName: member,
      hub,
      hubName: "test-hub",
      member,
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
      serviceRevision: "3".repeat(64),
      synthetic: {
        version: release.version,
        archiveSize: archive.length,
        archive: await digest(archive),
        binarySize: binary.length,
        binary: await digest(binary),
      },
    };
    this.rig = {
      dir,
      config,
      now: () => now,
      withVerifiedGuest: async (expected, run) => {
        check(
          this.claim && !this.active &&
            expected.machineId === this.expected.machineId &&
            expected.planDigest === this.expected.planDigest &&
            expected.providerBinding === this.expected.providerBinding,
        );
        this.active = true;
        try {
          return await run();
        } finally {
          this.active = false;
        }
      },
      sources: {
        archive: () => Promise.resolve(archive),
        workflow: () => Promise.resolve(workflow),
        behavior: () => Promise.resolve(behavior),
        secret: (n) => Promise.resolve(this.secret(n)),
      },
      hub: (origin, req) => {
        check(origin === hub && req.name === member);
        this.call(req.op);
        this.logs.push(JSON.stringify(req));
        if (this.down) throw new Unavailable();
        let data;
        switch (req.op) {
          case "federation.member.get":
            data = {
              member: this.accepted ? this.record : null,
              now: iso(this.hubClock),
            };
            break;
          case "federation.token.list":
            data = {
              tokens: this.issued && !this.accepted
                ? [{ memberName: member, expiresAt: iso(now + 600000) }]
                : [],
            };
            break;
          case "federation.token.create":
            check(!this.issued && req.duration === "10m");
            this.issued = true;
            this.fail(req.op);
            data = {
              token: { memberName: member, expiresAt: iso(now + 600000) },
              joinToken: this.secrets.get("join"),
            };
            break;
        }
        return Promise.resolve({ hub: "test-hub", data });
      },
    };
    await initializeSimulation(dir, config);
  }
  async run(input: unknown = this.expected) {
    const out = await bootstrap(input, { ...this.rig });
    this.logs.push(JSON.stringify(out));
    return out;
  }
  async scan() {
    const surface = [
      ...this.logs,
      JSON.stringify(this.rig.config),
      JSON.stringify(this.calls),
    ];
    for await (const file of Deno.readDir(this.rig.dir)) {
      surface.push(await Deno.readTextFile(this.rig.dir + "/" + file.name));
    }
    for (const value of this.secrets.values()) {
      assert(
        !surface.some((line) => line.includes(value)),
        "secret on captured surface",
      );
    }
  }
}

async function lab(run: (l: Lab) => Promise<void>) {
  const base = await Deno.makeTempDir();
  const l = new Lab();
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
    onError: () => new Response(null, { status: 500 }),
  }, async (req) => {
    try {
      return await l.handle(req);
    } catch {
      return new Response(l.secrets.get("club"), { status: 500 });
    }
  });
  try {
    await l.setup(base + "/state", "http://127.0.0.1:" + server.addr.port);
    try {
      await run(l);
    } finally {
      await l.scan();
    }
  } finally {
    await server.shutdown();
    await Deno.remove(base, { recursive: true });
  }
}

Deno.test("first apply, repeat and guarded member capability", () =>
  lab(async (l) => {
    const before = await l.run();
    assertEquals(before.status, "ready");
    assertEquals(before.memberId, l.mid);
    assertEquals(before.instanceId, l.instance);
    assert(before.simulated && before.synthetic);
    assertEquals(await l.run(), before);
    for (
      const op of [
        "activate",
        "repo",
        "mint",
        "join",
        "start",
        "federation.token.create",
        "remove-join",
      ]
    ) assertEquals(l.count(op), 1, op);
    assert(!l.files.has("join"));
    const m = boundMember(l.expected, l.rig);
    await m.validate();
    await m.submit(unique());
    await m.history(unique());
    await m.measure();
    await assertRejects(() => m.history("invalid"));
    l.claim = false;
    await assertRejects(() => m.measure());
  }));

Deno.test("reopen after lost acknowledgement of each guest effect", async () => {
  for (
    const op of [
      "prepare",
      "put:release.0",
      "activate",
      "put:club",
      "repo",
      "install",
      "configure",
      "grant",
      "mint",
      "deliver",
      "put:join",
      "join",
      "start",
      "remove-join",
    ]
  ) {
    await lab(async (l) => {
      l.drop = op;
      assertEquals((await l.run()).status, "blocked", op);
      const retry = await l.run();
      assertEquals(retry.status, "ready", op);
      assertEquals(retry.memberId, l.mid);
      for (
        const once of [
          "repo",
          "activate",
          "mint",
          "join",
          "start",
          "remove-join",
          "federation.token.create",
        ]
      ) assertEquals(l.count(once), 1, op);
    });
  }
});
Deno.test("accepted exchange with lost reply reuses native join on restart", () =>
  lab(async (l) => {
    l.loseExchange = true;
    assertEquals((await l.run()).status, "pending");
    assert(l.accepted && l.guest.token);
    const joining = l.nativeJoin;
    l.guest.running = false;
    l.loseExchange = false;
    assertEquals((await l.run()).memberId, l.mid);
    assertEquals(l.nativeJoin, joining);
    assertEquals(l.count("join"), 1);
    assertEquals(l.count("federation.token.create"), 1);
    assertEquals(l.count("remove-join"), 1);
  }));
Deno.test("ADV-1-2 Hub visibility before local success preserves the token", () =>
  lab(async (l) => {
    l.link.instances[0].result = "waiting";
    const pending = await l.run();
    assertEquals(pending.status, "pending");
    assert(l.accepted && l.files.has("join"));
    assertEquals(l.count("remove-join"), 0);
    l.link.instances[0].result = "ok";
    assertEquals((await l.run()).status, "ready");
    assertEquals(l.count("remove-join"), 1);
    assertEquals(l.count("federation.token.create"), 1);
  }));
Deno.test("ADV-1-1 valid receipt with wrong owner blocks use", async () => {
  for (const file of ["club", "join", "access"]) {
    await lab(async (l) => {
      l.badOwner = file;
      assertEquals((await l.run()).status, "blocked");
      assertEquals(l.count("start"), 0);
      assertEquals(l.count("join"), 0);
    });
  }
});
Deno.test("pending before, during and after enrollment", () =>
  lab(async (l) => {
    l.down = true;
    assertEquals((await l.run()).enrollment, "pending");
    assertEquals(l.count("federation.member.get"), 3);
    assertEquals(l.count("prepare"), 0);
    l.down = false;
    l.onCall = (op) => {
      if (op === "start") l.down = true;
    };
    const pending = await l.run();
    assertEquals(pending.visibility, "pending");
    assert(l.guest.token);
    l.down = false;
    assertEquals((await l.run()).status, "ready");
    l.down = true;
    const after = await l.run();
    assertEquals(after.status, "pending");
    assertEquals(after.visibility, "pending");
    assertEquals(after.memberId, l.mid);
    l.down = false;
    assertEquals((await l.run()).status, "ready");
    assertEquals(l.count("federation.token.create"), 1);
  }));
Deno.test("uncertain issuance without a file cannot remint", () =>
  lab(async (l) => {
    l.drop = "federation.token.create";
    assertEquals((await l.run()).status, "blocked");
    assertEquals((await l.run()).reason, "reconcile");
    assertEquals(l.count("federation.token.create"), 1);
    assertEquals(l.count("start"), 0);
  }));
Deno.test("expired stage, refused link and collisions fail closed", async () => {
  await lab(async (l) => {
    l.drop = "join";
    await l.run();
    l.rig.now = () => now + 601000;
    l.hubClock = now + 601000;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("start"), 0);
    assertEquals(l.count("federation.token.create"), 1);
  });
  await lab(async (l) => {
    l.accepted = true;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("prepare"), 0);
  });
  await lab(async (l) => {
    l.issued = true;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("federation.token.create"), 0);
  });
  await lab(async (l) => {
    l.guest.link = "refused";
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("prepare"), 0);
  });
});
Deno.test("reject stale, historical or inconsistent identity and runtime", () =>
  lab(async (l) => {
    assertEquals((await l.run()).status, "ready");
    const row = l.record.live.instances[0];
    row.lastSeenAt = iso(now - 89999);
    assertEquals((await l.run()).status, "ready");
    for (const t of [now - 90000, now + 1]) {
      row.lastSeenAt = iso(t);
      assert((await l.run()).status !== "ready");
    }
    l.hubClock = now - 200000;
    row.lastSeenAt = iso(l.hubClock);
    assertEquals((await l.run()).status, "blocked");
    l.hubClock = now;
    row.lastSeenAt = iso();
    const fp = l.record.fingerprint;
    for (
      const [target, changes] of [
        [l.record, {
          name: "foreign",
          memberId: unique(),
          role: "hub",
          status: "offline",
        }],
        [fp, {
          tls: false,
          remoteOnly: true,
          authMode: "none",
          swampVersion: "other",
          workers: { total: 1 },
        }],
        [row, {
          instanceId: unique(),
          runtime: { startedAt: l.started, ready: false },
        }],
        [l.record.live, { instances: [] }],
        [l.link, {
          hubUrl: "http://127.0.0.1:2",
          memberId: unique(),
          state: "mismatched",
          hubName: "wrong",
        }],
        [l.guest, {
          workflow: zero,
          behavior: zero,
          service: zero,
          binary: zero,
          link: "refused",
        }],
      ] as const
    ) {
      for (const [key, value] of Object.entries(changes)) {
        const prev = Reflect.get(target, key);
        Reflect.set(target, key, value);
        assert((await l.run()).status !== "ready", key);
        Reflect.set(target, key, prev);
      }
    }
    for (const key of ["tls", "authenticated", "ready"]) {
      l.alterProbe = (p) => {
        p[key] = false;
      };
      assertEquals((await l.run()).status, "blocked", key);
    }
    let n = 0;
    l.alterProbe = (p) => {
      if (++n === 2) p.instanceId = unique();
    };
    assertEquals((await l.run()).status, "blocked");
    l.grants.length = 0;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("grant"), 3);
    assertEquals(l.count("start"), 1);
  }));
Deno.test("claim lost between writes, checkpoint binding and input validation", () =>
  lab(async (l) => {
    for (
      const bad of [
        { token: unique() },
        { command: "exec" },
        { hub: "https://example.invalid" },
        { version: pin },
        { machineId: unique() },
        { providerBinding: zero },
        { planDigest: zero },
      ]
    ) {
      assertEquals((await l.run({ ...l.expected, ...bad })).status, "blocked");
    }
    const config = l.rig.config;
    for (
      const nox of [
        "https://example.invalid",
        "http://localhost:1234",
        "http://127.0.0.1:3000@host",
        "http://127.0.0.1:3/path",
      ]
    ) {
      await assertRejects(() =>
        initializeSimulation(l.rig.dir + "-invalid", { ...config, nox })
      );
    }
    await assertRejects(() =>
      initializeSimulation(
        l.rig.dir + "-live",
        { ...config, simulated: false } as unknown as typeof config,
      )
    );
    assertEquals(l.calls.length, 0);
    l.onCall = (op) => {
      if (op === "put:club") l.claim = false;
    };
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.at(-1), "put:club");
    const count = l.calls.length;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.length, count);
    l.claim = true;
    l.rig.config = { ...config, serviceRevision: zero };
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.length, count);
    l.rig.config = config;
    await Deno.writeTextFile(l.rig.dir + "/state.json", "{}");
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.length, count);
  }));
Deno.test("concurrent controllers cannot interleave effects", () =>
  lab(async (l) => {
    const results = await Promise.all([l.run(), l.run()]);
    assertEquals(results.map((r) => r.status).sort(), ["blocked", "ready"]);
    assertEquals(l.count("mint"), 1);
  }));
Deno.test("bounded transfers preserve every byte of the release", () => {
  const parts = pieces(new Uint8Array(release.archiveSize));
  assertEquals(parts.map((p) => p.length), [52428800, 47630737]);
  assertEquals(parts[1].byteOffset, parts[0].length);
  assert(parts.every((p) => p.length <= 64 * 1024 * 1024));
  assertEquals(release.binarySize, 298779560);
});
Deno.test("reject wrong artifacts, guest architecture, grants and client", async () => {
  for (const field of ["archive", "workflow", "behavior"] as const) {
    await lab(async (l) => {
      l.rig.sources[field] = () => Promise.resolve(bytes("invalid"));
      assertEquals((await l.run()).status, "blocked");
      assertEquals(l.count("activate"), 0);
    });
  }
  await lab(async (l) => {
    l.guest.arch = "arm64";
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("prepare"), 0);
  });
  await lab(async (l) => {
    l.grants.push("admin access:*");
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("mint"), 0);
  });
  await lab(async (l) => {
    l.onCall = (op) => {
      if (op === "probe") l.files.set("access", bytes(unique()));
    };
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("remove-join"), 0);
  });
});
Deno.test("reject bad receipts, exec errors and redirects without leaking errors", () =>
  lab(async (l) => {
    l.badReceipt = "release.0";
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("activate"), 0);
    for (
      const fault of [
        { exitCode: 1 },
        { error: l.secrets.get("join") },
        { timedOut: true },
        { signal: "TERM" },
        { truncated: { stdout: false, stderr: true } },
        { stdout: "{" },
      ]
    ) {
      l.badExec = fault;
      assertEquals((await l.run()).status, "blocked");
    }
    l.badExec = {};
    l.redirect = true;
    assertEquals((await l.run()).status, "blocked");
    assert(!l.logs.some((s) => s.endsWith("/sink")));
  }));
Deno.test("absolute deadline includes a stalled body", () =>
  lab(async (l) => {
    l.stalled = true;
    l.rig.deadlineMs = 100;
    assertEquals((await l.run()).status, "blocked");
  }));

Deno.test("fresh inspect and final claim check on each dispatch", () =>
  lab(async (l) => {
    let current = true;
    let observations = 0;
    let fault = {};
    l.rig.withVerifiedGuest = guestGuard(l.rig.config, async (fn) => {
      check(!l.active);
      l.active = true;
      try {
        return await fn({
          planDigest: l.expected.planDigest,
          vmName: member,
          nox: l.rig.config.nox,
          inspect: () => {
            observations++;
            return Promise.resolve({
              ...l.expected,
              simulated: true,
              vmName: member,
              status: "owned",
              running: true,
              agentReady: true,
              ...fault,
            });
          },
          current: () => Promise.resolve(current),
        });
      } finally {
        l.active = false;
      }
    });
    for (
      fault of [
        { status: "absent" },
        { agentReady: false },
        { running: false },
        { vmName: "other" },
        { machineId: unique() },
        { providerBinding: zero },
        { planDigest: zero },
        { simulated: false },
      ]
    ) {
      assertEquals((await l.run()).status, "blocked");
    }
    fault = {};
    current = false;
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.length, 0);
    current = true;
    observations = 0;
    l.onCall = (op) => {
      if (op === "federation.token.create") fault = { machineId: unique() };
    };
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.calls.at(-1), "federation.token.create");
    assertEquals(observations, l.calls.length + 1);
    assert(!l.guest.token);
  }));

Deno.test("behavior writes a sanitized observation only under composition", () =>
  lab(async (l) => {
    const ctx = {
      writeResource: (_spec: string, name: string, data: unknown) => {
        l.logs.push(JSON.stringify(data));
        return Promise.resolve({ name });
      },
    };
    await assertRejects(() => model.methods.bootstrap.execute(l.expected, ctx));
    assertEquals(l.calls.length, 0);
    const op = serveModel(l.rig).methods.bootstrap;
    assertEquals((await op.execute(l.expected, ctx)).dataHandles, [{
      name: "member",
    }]);
    assertEquals(JSON.parse(l.logs.at(-1)!).status, "ready");
  }));

Deno.test("guest digest, extraction and version failures never activate", async () => {
  for (const phase of ["assemble", "extract", "version"]) {
    await lab(async (l) => {
      const exec = l.exec.bind(l);
      l.exec = async (scope, op, args) => {
        const real = await exec(scope, op, args);
        if (op !== phase) return real;
        return phase === "version"
          ? "swamp other"
          : { ...Object(real), sha256: zero };
      };
      assertEquals((await l.run()).status, "blocked");
      assertEquals(l.count("activate"), 0);
      assertEquals(l.count("put:club"), 0);
    });
  }
});

Deno.test("a Hub read consuming the entire deadline still leaves enrollment pending", () =>
  lab(async (l) => {
    l.rig.deadlineMs = 200;
    l.rig.hub = () => new Promise(() => {});
    const result = await l.run();
    assertEquals(result.enrollment, "pending");
    assertEquals(result.reason, "hub-unavailable");
    assertEquals(l.count("prepare"), 0);
  }));

Deno.test("runtime-only credential source failure is never forwarded", () =>
  lab(async (l) => {
    l.rig.sources.secret = () =>
      Promise.reject(new Error(l.secrets.get("signin")));
    const outcome = await l.run();
    assertEquals(outcome.status, "blocked");
    assertEquals(l.count("start"), 0);
  }));

Deno.test("refuse unexpected origin, peer or grant on retry", () =>
  lab(async (l) => {
    assertEquals((await l.run()).status, "ready");
    l.guest.configuredHub = "http://127.0.0.1:2";
    assertEquals((await l.run()).status, "blocked");
    l.guest.configuredHub = hub;
    l.record.live.instances.push({
      ...l.record.live.instances[0],
      instanceId: unique(),
    });
    assertEquals((await l.run()).status, "blocked");
    l.record.live.instances.pop();
    l.grants.push("admin access:*");
    assertEquals((await l.run()).status, "blocked");
    assertEquals(l.count("federation.token.create"), 1);
  }));
