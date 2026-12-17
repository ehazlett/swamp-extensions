// Stateful simulator of the Nox guest agent and the member helper behind it.
// It serves guest_adapter.ts and goes with it (swamp-extens-40). The serve
// package tests its SSH transport with its own member fixture.
import {
  bytes,
  check,
  defaultLayout,
  digest,
  release,
  unit,
} from "../serve/state.ts";
import { principal } from "../serve/install.ts";
const { root, owner, helper } = defaultLayout;
const member = "demo";
const binary = bytes("simulated executable");
const pin = release.version;
const unique = () => crypto.randomUUID();
const zero = "0".repeat(64);
export const now = Date.UTC(2026, 11, 16, 12);
const iso = (t = now) => new Date(t).toISOString();
export class GuestFixture {
  hubUrl = "http://127.0.0.1:18081";
  vmName = "demo";
  readonly expected = {
    planDigest: "1".repeat(64),
    providerBinding: "2".repeat(64),
    machineId: unique(),
  };
  readonly secrets = new Map<string, string>(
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
    hubUrl: this.hubUrl,
    configuredHubUrl: this.hubUrl,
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
  async exec(scope: string, op: string, a: string[]): Promise<unknown> {
    const g = this.guest;
    const f = this.files;
    const value = (name: string) =>
      new TextDecoder().decode(f.get(name) ?? new Uint8Array());
    if (op !== "inspect" && op !== "prepare") check(g.scope === scope);
    switch (op) {
      case "inspect":
        return { ...g };
      case "prepare":
        check(!g.scope && a.join(" ") === owner + " 0700");
        g.scope = scope;
        break;
      case "stat": {
        const name = a[0].split("/").at(-1)!;
        check(f.has(name));
        return {
          owner: this.badOwner === name ? "other" : owner,
          scope,
          regular: true,
          mode: "0600",
          links: 1,
          parentOwner: owner,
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
            "User=" + owner,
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
          principal: g.client === "absent" ? null : principal,
          valid: g.client !== "absent",
          scope,
        };
      case "grant":
        check(a[5] === principal);
        this.grants.push(a[7] + " " + a[9]);
        break;
      case "mint":
        check(g.client === "absent" && a.at(-1) === principal);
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
              "swamp serve hub join " + this.hubUrl +
                " --token-file " + root + "/join",
        );
        g.configuredHub = this.hubUrl;
        break;
      case "start":
        check(
          g.configuredHub === this.hubUrl &&
            a.join(" ") === "systemctl enable --now " + unit,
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
      check(url.pathname === "/api/v1/vms/" + this.vmName + "/files");
      const data = new Uint8Array(await req.arrayBuffer());
      if (data.length > 64 * 1024 * 1024) {
        return new Response(null, { status: 413 });
      }
      check(
        url.searchParams.get("mode") === "0600" &&
          url.searchParams.get("owner") === owner,
      );
      const path = url.searchParams.get("path")!;
      check(path.startsWith(root + "/"));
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
      check(
        req.method === "POST" &&
          url.pathname === "/api/v1/vms/" + this.vmName + "/exec",
      );
      const input = await req.json();
      this.logs.push(JSON.stringify(input));
      const [program, scope, op, ...args] = input.argv;
      check(
        program === helper && input.user === "root" &&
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
}
