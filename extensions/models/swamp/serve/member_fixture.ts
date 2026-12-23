/**
 * Test double of the member helper (member_helper.ts is the real one, and
 * check_member.ts runs it against a real swamp). The simulation scenarios
 * use this double to make faults the real member cannot: lost replies,
 * patched probes, foreign owners. The harness sshd runs it for every
 * command serve sends: `member_fixture.ts <member dir> <scope> <op> [args]`.
 *
 * Files are real: serve's copies and deliveries land under `<member
 * dir>/root`, and `stat` reports their real mode and link count. Everything
 * else a member would do (tar, systemd, the swamp CLI) is simulated from
 * `<member dir>/state.json`, which the scenarios also read and edit. It has
 * no dependency, so it starts without the module cache.
 */
const [dir, scope, op, ...a] = Deno.args;
const zero = "0".repeat(64);
const binary = new TextEncoder().encode("simulated executable");
const text = (b: Uint8Array) => new TextDecoder().decode(b);
async function digest(data: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice()))
    .toHex();
}
function check(condition: unknown): asserts condition {
  if (!condition) {
    console.error("refused");
    Deno.exit(1);
  }
}

/** What the scenarios and the helper share. Never a secret value. */
export interface MemberState {
  root: string;
  owner: string;
  unit: string;
  hubUrl: string;
  version: string;
  principal: string;
  /** Where the test's sentinels are; the access token is read from it. */
  secretsFile: string;
  guest: {
    arch: string;
    os: string;
    scope: string | null;
    binary: string | null;
    version: string | null;
    repo: boolean;
    workflow: string | null;
    behavior: string | null;
    service: string | null;
    client: string;
    configuredHub: string | null;
    running: boolean;
    link: string;
    listen: string | null;
    admin: boolean;
    /** A user's file in the place of one of the serve's own. */
    shadow?: string | null;
    userContent?: { workflows: number; definitions: number };
  };
  grants: string[];
  accepted: boolean;
  issued: boolean;
  /** SHA-256 of the join token the Hub issued. */
  joinDigest: string | null;
  loseExchange: boolean;
  nativeJoin: string | null;
  /** A file whose owner is reported as someone else. */
  badOwner: string;
  /** Make the next commands fail the way SSH commands do. */
  fault: "" | "exit" | "stderr" | "garbage" | "signal" | "stall";
  /** Replace or patch the reply of an operation. */
  alter: Record<string, unknown>;
  probes: number;
  /** Patch the probe reply: always, or only on the nth probe. */
  probePatch: Record<string, unknown>;
  probePatchOn: number;
  instance: string;
  started: string;
  link: Record<string, unknown> & { state: string };
  /** Replies of `member` commands, by the words after the flags. */
  replies: Record<string, unknown>;
  measure: unknown;
  /** How often `reconfigure` replaced the unit. */
  restarts?: number;
  /** The serve was stopped after it ran: its next start is a new instance. */
  stopped?: boolean;
}

const stateFile = dir + "/state.json";
const s: MemberState = JSON.parse(await Deno.readTextFile(stateFile));
const g = s.guest;
const save = () => Deno.writeTextFile(stateFile, JSON.stringify(s));
const file = (name: string) => s.root + "/" + name;
async function read(name: string) {
  try {
    return await Deno.readFile(file(name));
  } catch {
    return null;
  }
}
const has = async (name: string) => (await read(name)) !== null;
const octal = (mode: number | null) =>
  ((mode ?? 0) & 0o7777).toString(8).padStart(4, "0");

/** A serve started again: a new instance, a minute after the last. */
function restarted() {
  s.instance = crypto.randomUUID();
  s.started = new Date(Date.parse(s.started) + 60000).toISOString();
  s.link = {
    ...s.link,
    instances: [{
      instanceId: s.instance,
      startedAt: s.started,
      stoppedAt: null,
      result: "ok",
      lastSuccessAt: new Date(Date.parse(s.started) + 30000).toISOString(),
    }],
  };
}

async function run(): Promise<unknown> {
  if (op !== "inspect" && op !== "prepare") check(g.scope === scope);
  switch (op) {
    case "inspect":
      return { ...g, token: await has("join") };
    case "prepare":
      check(!g.scope && a.join(" ") === s.owner + " 0700");
      await Deno.mkdir(s.root, { mode: 0o700 });
      g.scope = scope;
      break;
    case "stat": {
      check(a[0].startsWith(s.root + "/"));
      const name = a[0].slice(s.root.length + 1);
      const info = await Deno.lstat(a[0]).catch(() => null);
      check(info && !name.includes("/"));
      const parent = await Deno.lstat(s.root);
      const who = (uid: number | null) =>
        uid === Deno.uid() ? s.owner : "other";
      return {
        owner: s.badOwner === name ? "other" : who(info.uid),
        scope,
        regular: info.isFile,
        mode: octal(info.mode),
        links: info.nlink,
        parentOwner: who(parent.uid),
        parentMode: octal(parent.mode),
      };
    }
    case "assemble": {
      const parts: Uint8Array[] = [];
      for (const path of a) {
        check(path.startsWith(s.root + "/release."));
        parts.push(await Deno.readFile(path));
      }
      const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let offset = 0;
      for (const part of parts) {
        data.set(part, offset);
        offset += part.length;
      }
      return { size: data.length, sha256: await digest(data) };
    }
    case "extract":
      check(a[0] === "tar" && a.at(-1) === "swamp");
      return { size: binary.length, sha256: await digest(binary) };
    case "version":
      return "swamp " + s.version;
    case "activate":
      check(a[0] === await digest(binary));
      g.binary = a[0];
      g.version = s.version;
      break;
    case "repo":
      check(!g.repo && g.binary && a.at(-1) === file("repo"));
      g.repo = true;
      break;
    case "install": {
      const name = a[0];
      const data = await read(name);
      check(
        g.repo && (name === "workflow" || name === "behavior") && data &&
          a[1] === await digest(data),
      );
      g[name] = a[1];
      break;
    }
    case "configure": {
      const unit = await read("unit");
      check(
        unit && a[0] === "version: 2" && a[1] === s.unit &&
          a[2] === await digest(unit),
      );
      const content = text(unit);
      check(
        [
          "User=" + s.owner,
          "--auth-mode token",
          "--cert-file " + file("cert"),
          "--key-file " + file("key"),
          "--ca-cert " + file("ca"),
          "SWAMP_API_KEY_FILE=" + file("club"),
          "EnvironmentFile=" + file("signin"),
        ].every((x) => content.includes(x)) &&
          // Remote-only needs the listener for its workers.
          (!content.includes(" --remote-only") ||
            content.includes(" --trusted-hosts ")),
      );
      for (const name of ["key", "ca", "cert", "club", "signin"]) {
        const value = await read(name);
        check(value && value.length > 0);
        if (name === "signin") {
          check(/^SWAMP_SIGNIN_TOKEN=\S+\n$/.test(text(value)));
        }
      }
      g.service = a[2];
      g.listen = /--trusted-hosts ([0-9.]+) /.exec(content)?.[1] ?? null;
      break;
    }
    case "stop":
      check(a.join(" ") === "systemctl stop " + s.unit);
      g.running = false;
      s.stopped = true;
      break;
    case "admin":
      check(
        !g.running && !g.admin &&
          a.join(" ") ===
            "swamp access token mint serve-admin --principal user:serve-admin",
      );
      await Deno.writeTextFile(file("admin"), "serve-admin.simulated", {
        mode: 0o600,
      });
      g.admin = true;
      break;
    case "reconfigure": {
      // The unit replaced in place; a running serve restarts as a new
      // instance, a minute after the last one started.
      const unit = await read("unit");
      check(
        unit && g.service && g.repo && a[0] === s.unit &&
          a[1] === await digest(unit),
      );
      g.service = a[1];
      g.listen = /--trusted-hosts ([0-9.]+) /.exec(text(unit))?.[1] ?? null;
      if (g.running) {
        s.restarts = (s.restarts ?? 0) + 1;
        restarted();
      }
      break;
    }
    case "access":
      // As the real helper reports it: swamp's own listings.
      return {
        scope,
        installed: g.client === "installed",
        grants: s.grants.map((grant) => {
          const [actions, on] = grant.split(" ");
          const [kind, ...pattern] = on.split(":");
          const [subjectKind, name] = s.principal.split(":");
          return {
            subject: { kind: subjectKind, name },
            effect: "allow",
            actions: actions.split(","),
            resource: { kind, pattern: pattern.join(":") },
            state: "active",
          };
        }),
        tokens: g.client === "absent" ? [] : [{
          name: "serve-probe",
          principalId: s.principal,
          effectiveState: "active",
        }],
      };
    case "grant":
      check(a[5] === s.principal);
      s.grants.push(a[7] + " " + a[9]);
      break;
    case "mint":
      check(g.client === "absent" && a.at(-1) === s.principal);
      g.client = "minted";
      break;
    case "deliver": {
      check(g.client === "minted" && a.includes("reveal"));
      // The token is made and kept on the member. It is in no reply.
      const secrets = JSON.parse(await Deno.readTextFile(s.secretsFile));
      await Deno.writeTextFile(file("access"), secrets.access, { mode: 0o600 });
      g.client = "installed";
      break;
    }
    case "join":
      check(
        !g.running && !g.configuredHub && g.service && await has("join") &&
          a.join(" ") ===
            "swamp serve hub join " + s.hubUrl + " --token-file " +
              file("join"),
      );
      g.configuredHub = s.hubUrl;
      break;
    case "start":
      check(
        g.configuredHub === s.hubUrl &&
          a.join(" ") === "systemctl enable --now " + s.unit,
      );
      g.running = true;
      if (s.stopped) {
        s.stopped = false;
        s.restarts = (s.restarts ?? 0) + 1;
        restarted();
      }
      if (g.link !== "joined") {
        const join = await read("join");
        check(join && s.issued && await digest(join) === s.joinDigest);
        s.nativeJoin ??= crypto.randomUUID();
        s.accepted = true;
        g.link = s.loseExchange ? "joining" : "joined";
      }
      break;
    case "probe": {
      const access = await read("access");
      const secrets = JSON.parse(await Deno.readTextFile(s.secretsFile));
      check(
        g.running && g.client === "installed" && access &&
          text(access) === secrets.access &&
          s.grants.includes("read access:swamp/federation"),
      );
      check(
        a.includes("--token-file") && a.includes(file("access")) &&
          a.includes("--ca-cert") && a.includes("https://localhost:9443"),
      );
      s.probes++;
      const probe = {
        ready: true,
        tls: true,
        authenticated: true,
        version: g.version,
        instanceId: s.instance,
        startedAt: s.started,
        link: {
          ...s.link,
          state: g.link === "joined" ? s.link.state : g.link,
        },
      };
      if (!s.probePatchOn || s.probePatchOn === s.probes) {
        Object.assign(probe, s.probePatch);
      }
      await save();
      return probe;
    }
    case "remove-join":
      check(await has("join") && s.accepted);
      await Deno.remove(file("join"));
      break;
    case "member": {
      const words = a.filter((x) => !x.startsWith("--") && !x.includes("/"));
      return s.replies[words.slice(0, 2).join(" ")] ?? { method: a.at(-1) };
    }
    case "measure":
      return s.measure ?? { digest: zero };
    default:
      check(false);
  }
  await save();
  return { ok: true };
}

if (import.meta.main) {
  check(dir && scope && op);
  if (s.fault === "stall") await new Promise((r) => setTimeout(r, 30000));
  let reply = await run();
  if (op in s.alter) {
    const change = s.alter[op];
    reply = typeof change === "object" && change !== null
      ? { ...Object(reply), ...change }
      : change;
  }
  switch (s.fault) {
    case "signal":
      Deno.kill(Deno.pid, "SIGKILL");
      break;
    case "garbage":
      console.log("{");
      break;
    case "stderr":
      console.error("warning: something the member printed");
      console.log(JSON.stringify(reply));
      break;
    default:
      console.log(JSON.stringify(reply));
  }
  if (s.fault === "exit") Deno.exit(1);
}
