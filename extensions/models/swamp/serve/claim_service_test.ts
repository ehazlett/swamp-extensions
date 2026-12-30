// The claim page (claim_service.ts), run locally with python3 against a fake
// Swamp Club on loopback. The sign-in is the real pinned `swamp auth login`
// under `script`, as on a Hub; `swamp auth whoami` is real too. Only
// `swamp repo init` is a stand-in: swamp's account gate needs a proof signed
// by the real Swamp Club, which a fake cannot give. The serve is a stand-in
// /ready on loopback and its journal a script.
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
} from "jsr:@std/assert@1.0.19";
import { claimService } from "./claim_service.ts";
import { hubSettings, normalClaimCode, serveYaml } from "./hub.ts";
import { linux } from "../test_plan.ts";

const CODE = "ABCD-EFGH-JKMN-PQRS";
const SWAMP = Deno.env.get("SWAMP_BIN") ?? "swamp";

const sha256 = async (text: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).toHex();

function freePort() {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  l.close();
  return port;
}

/** The fake Club: device flow, API keys and whoami, approved by the test. */
function fakeClub() {
  let n = 0;
  const devices = new Map<string, { userCode: string; user?: string }>();
  const keys = new Map<string, string>();
  const handed: string[] = [];
  let club = "";
  const server: Deno.HttpServer<Deno.NetAddr> = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req): Promise<Response> => {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.json() : {};
      if (url.pathname === "/api/auth/device/code") {
        n++;
        const deviceCode = "dev-" + crypto.randomUUID();
        const userCode = "UC" + String(n).padStart(2, "0") + "-" +
          crypto.randomUUID().slice(0, 4).toUpperCase();
        devices.set(deviceCode, { userCode });
        handed.push(deviceCode, userCode);
        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: club + "/device",
          verification_uri_complete: club + "/device?user_code=" + userCode,
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.pathname === "/api/auth/device/token") {
        const d = devices.get(body.device_code);
        if (!d?.user) {
          return Response.json({ error: "authorization_pending" }, {
            status: 400,
          });
        }
        const token = "sess-" + d.user + "-" + crypto.randomUUID();
        handed.push(token);
        return Response.json({ access_token: token, token_type: "bearer" });
      }
      if (url.pathname === "/api/auth/api-key/create") {
        const user = /^Bearer sess-([a-z0-9-]+?)-[0-9a-f-]{36}$/.exec(
          req.headers.get("authorization") ?? "",
        )?.[1];
        if (!user) return new Response("no", { status: 401 });
        const key = "swamp_" + crypto.randomUUID().replaceAll("-", "");
        keys.set(key, user);
        handed.push(key);
        return Response.json({ id: "key-" + keys.size, key });
      }
      if (url.pathname === "/api/whoami") {
        const user = keys.get(req.headers.get("x-api-key") ?? "");
        if (!user) {
          return Response.json({ authenticated: false }, { status: 401 });
        }
        return Response.json({
          authenticated: true,
          id: "sub-" + user,
          username: user,
          email: user + "@example.invalid",
          name: user,
          collectives: [],
        });
      }
      return new Response("not found", { status: 404 });
    },
  );
  club = "http://127.0.0.1:" + server.addr.port;
  return {
    club,
    handed,
    approve(userCode: string, user: string) {
      for (const d of devices.values()) {
        if (d.userCode === userCode) d.user = user;
      }
    },
    stop: () => server.shutdown(),
  };
}

/** A stand-in serve: /ready answers 200 once `ready` is set. */
function fakeServe() {
  const state = { ready: false };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) =>
      new URL(req.url).pathname === "/ready" && state.ready
        ? Response.json({ ready: true })
        : new Response("starting", { status: 503 }),
  );
  return { state, port: server.addr.port, stop: () => server.shutdown() };
}

interface Rig {
  root: string;
  port: number;
  club: ReturnType<typeof fakeClub>;
  serve: ReturnType<typeof fakeServe>;
  proc: Deno.ChildProcess;
  out: () => string;
  journal: string;
  stop(): Promise<void>;
  restart(): Promise<void>;
}

async function rig(
  opts: {
    windowEnds?: number;
    template?: string;
    serveYaml?: string;
    retrySeconds?: number;
  } = {},
): Promise<Rig> {
  const root = await Deno.makeTempDir({ prefix: "claim-" });
  for (const d of ["config", "home", "repo", "claim", "bin"]) {
    await Deno.mkdir(root + "/" + d, { mode: 0o700 });
  }
  const club = fakeClub();
  const serve = fakeServe();
  const s = hubSettings.parse({
    target: {
      address: "hub",
      port: 22,
      user: "root",
      hostKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwoJqEX+UZOwlWOAVLsIOmK7W/7GW6ial4Ob2Xj245I",
      hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
      key: { vault: "v", key: "k" },
      fleet: "f",
      host: "h",
    },
    layout: { root },
    serve: {
      port: serve.port,
      oauth: { claim: { code: { vault: "v", key: "c" } } },
      trustedHosts: ["hub.example"],
      dashboard: true,
    },
    proxy: { listen: "10.0.0.1", port: 9090, allow: ["10.0.0.2"] },
  });
  await Deno.writeTextFile(
    root + "/claim/serve.yaml.in",
    opts.template ?? serveYaml(s),
  );
  if (opts.serveYaml) {
    await Deno.mkdir(root + "/repo/.swamp");
    await Deno.writeTextFile(root + "/repo/.swamp/serve.yaml", opts.serveYaml);
  }
  // swamp itself, except repo init (see the top of this file).
  const swamp = root + "/bin/swamp";
  await Deno.writeTextFile(
    swamp,
    `#!/bin/sh\nif [ "$1" = repo ]; then mkdir -p "$3/.swamp"; exit 0; fi\nexec ${SWAMP} "$@"\n`,
    { mode: 0o755 },
  );
  const journal = root + "/journal.txt";
  await Deno.writeTextFile(journal, "");
  const journalctl = root + "/bin/journalctl";
  await Deno.writeTextFile(journalctl, `#!/bin/sh\ncat ${journal}\n`, {
    mode: 0o755,
  });
  const port = freePort();
  await Deno.writeTextFile(
    root + "/claim/config.json",
    JSON.stringify({
      root,
      binary: swamp,
      club: club.club,
      port,
      servePort: serve.port,
      serveUnit: "swamp-hub",
      dashboard: true,
      windowEnds: opts.windowEnds ?? Math.floor(Date.now() / 1000) + 3600,
      windowId: "w-1",
      codeSha256: await sha256(normalClaimCode(CODE)),
      maxAttempts: 4,
      journalctl,
      path: "/usr/local/bin:/usr/bin:/bin",
      retrySeconds: opts.retrySeconds ?? 0.5,
      pollSeconds: 0.3,
      lingerSeconds: 0.5,
    }),
  );
  await Deno.writeTextFile(root + "/claim/claim.py", claimService);
  let output = "";
  const start = async () => {
    const proc = new Deno.Command("python3", {
      args: ["-I", root + "/claim/claim.py", root + "/claim/config.json"],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const decoder = new TextDecoder();
    for (const stream of [proc.stdout, proc.stderr]) {
      (async () => {
        for await (const chunk of stream) output += decoder.decode(chunk);
      })();
    }
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch("http://127.0.0.1:" + port + "/claim/status");
        await r.body?.cancel();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    return proc;
  };
  const r: Rig = {
    root,
    port,
    club,
    serve,
    proc: await start(),
    out: () => output,
    journal,
    async stop() {
      try {
        r.proc.kill("SIGTERM");
      } catch { /* gone */ }
      await r.proc.status;
      await club.stop();
      await serve.stop();
      await Deno.remove(root, { recursive: true });
    },
    async restart() {
      try {
        r.proc.kill("SIGTERM");
      } catch { /* gone */ }
      await r.proc.status;
      r.proc = await start();
    },
  };
  return r;
}

class Browser {
  cookie = "";
  constructor(readonly r: Rig, readonly address: string) {}
  headers(extra: Record<string, string> = {}) {
    return {
      "X-Forwarded-For": "203.0.113.9, " + this.address,
      ...(this.cookie ? { Cookie: this.cookie } : {}),
      ...extra,
    };
  }
  async start(code: string, extra: Record<string, string> = {}) {
    const res = await fetch(
      "http://127.0.0.1:" + this.r.port + "/claim/start",
      {
        method: "POST",
        headers: this.headers({
          "Content-Type": "application/json",
          ...extra,
        }),
        body: JSON.stringify({ code }),
      },
    );
    const set = res.headers.get("set-cookie");
    if (set) {
      assertMatch(set, /HttpOnly; SameSite=Strict/);
      this.cookie = set.split(";")[0];
    }
    return { status: res.status, body: await res.json() };
  }
  async status() {
    const res = await fetch(
      "http://127.0.0.1:" + this.r.port + "/claim/status",
      { headers: this.headers() },
    );
    return await res.json();
  }
  async until(
    test: (s: Record<string, unknown>) => boolean,
    what: string,
    ms = 30000,
  ) {
    const end = Date.now() + ms;
    let last: Record<string, unknown> = {};
    while (Date.now() < end) {
      last = await this.status();
      if (test(last)) return last;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(
      "timed out waiting for " + what + ": " + JSON.stringify(last) + "\n" +
        this.r.out(),
    );
  }
}

const waiting = (s: Record<string, unknown>) =>
  (s.attempt as { state?: string } | undefined)?.state === "waiting";
const attemptOf = (s: Record<string, unknown>) =>
  s.attempt as { state: string; userCode: string; uri: string };

const opts = { sanitizeOps: false, sanitizeResources: false };

/** Nothing the Club handed out, nor the claim code, outside auth.json. */
async function scan(r: Rig) {
  const secrets = [...r.club.handed.filter((x) => !x.startsWith("UC")), CODE];
  const seen: string[] = [r.out()];
  for (const f of ["lock", "claimed.json", "done"]) {
    seen.push(await Deno.readTextFile(r.root + "/claim/" + f).catch(() => ""));
  }
  seen.push(
    await Deno.readTextFile(r.root + "/repo/.swamp/serve.yaml").catch(() => ""),
  );
  for (const text of seen) {
    for (const s of secrets) assert(!text.includes(s), "leaked: " + s);
  }
  // The user codes are shown to the browser, never logged.
  for (const s of r.club.handed.filter((x) => x.startsWith("UC"))) {
    assert(!r.out().includes(s), "a user code is in the log");
  }
}

Deno.test({
  name: "claim: one claim, the serve's sign-in passed on, then done",
  ...opts,
  ignore: !linux,
  async fn() {
    const r = await rig();
    try {
      const page = await fetch("http://127.0.0.1:" + r.port + "/");
      assertEquals(page.status, 200);
      assertMatch(await page.text(), /Claim this Hub/);
      const api = await fetch("http://127.0.0.1:" + r.port + "/api/v1/health");
      assertEquals(api.status, 503);
      await api.body?.cancel();

      const b = new Browser(r, "198.51.100.1");
      assertEquals((await b.status()).state, "open");
      assertEquals((await b.start("WRONG-CODE-0000-0000")).status, 403);
      assertEquals(
        (await b.start(CODE, { Origin: "https://evil.example" })).status,
        403,
      );
      // Lower case and spaces are the same code.
      const started = await b.start(CODE.toLowerCase().replaceAll("-", " "));
      assertEquals(started.status, 200, JSON.stringify(started.body));
      const s = await b.until(waiting, "the Club code");
      const a = attemptOf(s);
      assertMatch(a.uri, /^http:\/\/127\.0\.0\.1:\d+\/device\?user_code=/);
      // Another visitor sees an open Hub and no code.
      const other = new Browser(r, "198.51.100.2");
      assertEquals(await other.status(), { state: "open" });

      r.club.approve(a.userCode, "alice");
      const claimed = await b.until(
        (x) => x.state === "claimed" && x.setup === "done",
        "the claim",
      );
      assertEquals(claimed.user, "alice");
      assertEquals(claimed.you, true);
      assertEquals(await other.status(), { state: "claimed" });
      assertEquals((await other.start(CODE)).status, 409);

      const yaml = await Deno.readTextFile(r.root + "/repo/.swamp/serve.yaml");
      assertMatch(yaml, /^ {2}admins: \["alice"\]$/m);
      assertMatch(yaml, /^ {2}allowed-users: \["alice"\]$/m);
      assert(!yaml.includes("__CLAIMER__"));
      const record = JSON.parse(
        await Deno.readTextFile(r.root + "/claim/claimed.json"),
      );
      assertEquals(record.user, "alice");
      assertEquals(record.address, "198.51.100.1");
      assertEquals(record.windowId, "w-1");
      for (const f of ["claimed.json", "lock"]) {
        assertEquals(
          (await Deno.stat(r.root + "/claim/" + f)).mode! & 0o777,
          0o600,
        );
      }
      // The sign-in is the Hub's now, and the attempts are gone.
      const auth = JSON.parse(
        await Deno.readTextFile(r.root + "/config/auth.json"),
      );
      assertEquals(auth.username, "alice");
      assertEquals(
        await Deno.stat(r.root + "/claim/attempts").catch(() => null),
        null,
      );
      // The real swamp agrees on who the Hub is signed in as.
      const who = await new Deno.Command(SWAMP, {
        args: ["auth", "whoami", "--json"],
        env: { SWAMP_CONFIG_DIR: r.root + "/config", SWAMP_NO_TELEMETRY: "1" },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        JSON.parse(new TextDecoder().decode(who.stdout)).username,
        "alice",
      );

      // The serve asks for its own sign-in: only the claimer sees it.
      await Deno.writeTextFile(
        r.journal,
        "starting\nFirst-time OAuth setup — visit https://club.example/device?code=SRV1-CODE and verify code: SRV1-CODE\n",
      );
      const relayed = await b.until((x) => x.serve !== null, "the relay");
      assertEquals(relayed.serve, {
        uri: "https://club.example/device?code=SRV1-CODE",
        userCode: "SRV1-CODE",
      });
      assertEquals(await other.status(), { state: "claimed" });

      r.serve.state.ready = true;
      await b.until((x) => x.ready === true, "the serve ready");
      const code = await r.proc.status;
      assertEquals(code.code, 0);
      assert(
        (await Deno.stat(r.root + "/claim/done")).isFile,
        "done is written",
      );
      await scan(r);
    } finally {
      await r.stop();
    }
  },
});

Deno.test({
  name: "claim: two racing, the first approval wins and the other is told",
  ...opts,
  ignore: !linux,
  async fn() {
    const r = await rig();
    try {
      const a = new Browser(r, "198.51.100.11");
      const b = new Browser(r, "198.51.100.12");
      assertEquals((await a.start(CODE)).status, 200);
      // One sign-in per address at a time.
      const again = new Browser(r, "198.51.100.11");
      assertEquals((await again.start(CODE)).status, 429);
      assertEquals((await b.start(CODE)).status, 200);
      const ca = attemptOf(await a.until(waiting, "a's code"));
      const cb = attemptOf(await b.until(waiting, "b's code"));
      assertNotEquals(ca.userCode, cb.userCode);
      r.club.approve(cb.userCode, "bob");
      await b.until((x) => x.state === "claimed" && x.you === true, "b wins");
      r.club.approve(ca.userCode, "alice");
      assertEquals(await a.status(), { state: "claimed" });
      await b.until((x) => x.setup === "done", "b's setup");
      const lock = JSON.parse(await Deno.readTextFile(r.root + "/claim/lock"));
      assertEquals(lock.user, "bob");
      const auth = JSON.parse(
        await Deno.readTextFile(r.root + "/config/auth.json"),
      );
      assertEquals(auth.username, "bob");
      assertMatch(
        await Deno.readTextFile(r.root + "/repo/.swamp/serve.yaml"),
        /admins: \["bob"\]/,
      );
      await scan(r);
    } finally {
      await r.stop();
    }
  },
});

Deno.test({
  name: "claim: a closed window, an owned Hub and wrong codes are refused",
  ...opts,
  async fn() {
    const closed = await rig({ windowEnds: Math.floor(Date.now() / 1000) - 1 });
    try {
      const b = new Browser(closed, "198.51.100.21");
      assertEquals((await b.status()).state, "closed");
      assertEquals((await b.start(CODE)).status, 403);
      assertEquals(
        await Deno.stat(closed.root + "/claim/attempts").catch(() => null),
        null,
      );
    } finally {
      await closed.stop();
    }
    const owned = await rig({
      serveYaml: 'version: 2\nauth:\n  mode: oauth\n  admins: ["carol"]\n',
    });
    try {
      const b = new Browser(owned, "198.51.100.22");
      assertEquals(await b.status(), { state: "owned" });
      assertEquals((await b.start(CODE)).status, 409);
    } finally {
      await owned.stop();
    }
    const guessed = await rig();
    try {
      const b = new Browser(guessed, "198.51.100.23");
      for (let i = 0; i < 5; i++) {
        assertEquals((await b.start("AAAA-AAAA-AAAA-AAA" + i)).status, 403);
      }
      // Locked out for a while, even with the right code.
      assertEquals((await b.start(CODE)).status, 429);
      assertEquals(
        (await new Browser(guessed, "198.51.100.24").start(CODE)).status,
        200,
      );
      assertMatch(guessed.out(), /wrong-code/);
    } finally {
      await guessed.stop();
    }
  },
});

Deno.test({
  name:
    "claim: a step after the lock fails, is retried, and survives a restart",
  ...opts,
  ignore: !linux,
  async fn() {
    // A template without the claimer's places fails the setup after the lock.
    const r = await rig({ template: "version: 2\n", retrySeconds: 0.5 });
    try {
      const b = new Browser(r, "198.51.100.31");
      assertEquals((await b.start(CODE)).status, 200);
      const a = attemptOf(await b.until(waiting, "the code"));
      r.club.approve(a.userCode, "dave");
      const failed = await b.until(
        (x) => x.setup === "failed",
        "the failed setup",
      );
      assertEquals(failed.error, "template");
      assertEquals(
        await Deno.stat(r.root + "/claim/claimed.json").catch(() => null),
        null,
      );
      // Still dave's after a restart of the page, and nobody else's.
      await r.restart();
      assertEquals(
        (await new Browser(r, "198.51.100.32").start(CODE)).status,
        409,
      );
      await Deno.writeTextFile(
        r.root + "/claim/serve.yaml.in",
        'version: 2\nauth:\n  admins: ["__CLAIMER__"]\n  allowed-users: ["__CLAIMER__"]\n',
      );
      const done = await b.until((x) => x.setup === "done", "the retry");
      assertEquals(done.user, "dave");
      assertMatch(
        await Deno.readTextFile(r.root + "/repo/.swamp/serve.yaml"),
        /admins: \["dave"\]/,
      );
      await scan(r);
    } finally {
      await r.stop();
    }
  },
});
