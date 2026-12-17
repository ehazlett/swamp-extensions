/**
 * Test rig: one member behind the harness sshd, its Hub, and the controller's
 * runtime. The `Remote` in the bench is the real `@swamp/ssh` path: either
 * `sshRemote(context)` inside swamp, or the relay to it (relay.ts). Nothing
 * here is used to make bootstrap decisions.
 */
import assert from "node:assert/strict";
import { z } from "npm:zod@4";
import { type SshTarget, sshTarget } from "../../provider/contract/contract.ts";
import {
  bootstrap,
  type DeliverSecret,
  initializeSimulation,
  measureBehavior,
  release,
  type Remote,
  type Runtime,
  smokeWorkflow,
  Unavailable,
  unit,
} from "./serve.ts";
import { bytes, check, digest } from "./state.ts";
import { principal } from "./install.ts";
import type { MemberState } from "./member_fixture.ts";

export const now = Date.UTC(2026, 11, 16, 12);
export const iso = (t = now) => new Date(t).toISOString();
export const unique = () => crypto.randomUUID();
export const zero = "0".repeat(64);
export const archive = bytes("compressed test payload");
export const binary = bytes("simulated executable");
export const workflow = bytes("workflow: " + smokeWorkflow);
export const behavior = bytes(measureBehavior);
export const member = "demo";
export const hub = "http://127.0.0.1:18081";

export const benchArgs = z.object({
  /** Reached through a fleet that pins the sshd's host key. */
  target: sshTarget,
  /** Fleets that must be refused: a wrong pin, and no pin at all. */
  wrongKeyFleet: z.string(),
  unpinnedFleet: z.string(),
  base: z.string(),
  keyFile: z.string(),
  secretsFile: z.string(),
  deno: z.string(),
  fixture: z.string(),
});
export type Bench = z.infer<typeof benchArgs> & {
  /** `@swamp/ssh` through swamp. */
  remote: Remote;
  /** Have `calls` SSH calls ready before a run with a short deadline. */
  reserve?: (calls: number) => Promise<void>;
  /** Run the composed behavior inside swamp, in one execution. */
  compose?: () => Promise<Record<string, unknown>>;
};

/**
 * Fills the secret seam for the tests: the bytes go over SSH standard input,
 * with the harness key and the pinned host key, never through `@swamp/ssh`.
 * swamp-extens-37 replaces it with `deliverSecret`.
 */
export function harnessSeam(keyFile: string, dir: string): DeliverSecret {
  return async (target, file, data, timeoutMs) => {
    check(/^[A-Za-z0-9._\/-]+$/.test(file.path) && file.mode === "0600");
    const known = dir + "/known_hosts";
    await Deno.writeTextFile(
      known,
      "[" + target.address + "]:" + target.port + " " + target.hostKey + "\n",
    );
    const child = new Deno.Command("ssh", {
      args: [
        "-i",
        keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "IdentityAgent=none",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UserKnownHostsFile=" + known,
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-p",
        String(target.port),
        target.user + "@" + target.address,
        "umask 077 && cat > '" + file.path + ".new' && mv '" + file.path +
        ".new' '" + file.path + "'",
      ],
      stdin: "piped",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(timeoutMs),
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(data);
    await writer.close();
    check((await child.status).success);
  };
}

export class Lab {
  readonly dir: string;
  readonly root: string;
  readonly expected = {
    planDigest: "1".repeat(64),
    providerBinding: "2".repeat(64),
    machineId: unique(),
  };
  readonly instance = unique();
  readonly mid = unique();
  readonly started = iso(now - 180000);
  readonly record = {
    name: member,
    memberId: this.mid,
    status: "online",
    role: "member",
    fingerprint: {
      swampVersion: release.version as string,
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
  readonly logs: string[] = [];
  readonly calls: string[] = [];
  /** How many of the calls went through `@swamp/ssh`. */
  sshCalls = 0;
  secrets!: Record<string, string>;
  rig!: Runtime;
  down = false;
  hubClock = now;
  drop = "";
  claim = true;
  active = false;
  onCall: (op: string) => void | Promise<void> = () => {};
  /** Runs after an operation took effect on the member. */
  after: (op: string) => void | Promise<void> = () => {};

  constructor(readonly bench: Bench, readonly target: SshTarget) {
    this.dir = bench.base + "/members/" + unique();
    this.root = this.dir + "/root";
  }
  get request() {
    return { ...this.expected, target: this.target };
  }
  count(op: string) {
    return this.calls.filter((x) => x === op).length;
  }
  async call(op: string) {
    check(this.active);
    this.calls.push(op);
    await this.onCall(op);
  }
  /** The effect happened. Now lose its acknowledgement. */
  fail(op: string) {
    if (this.drop === op) {
      this.drop = "";
      throw new Error(this.secrets.club);
    }
  }
  secret(name: string) {
    return bytes(this.secrets[name]);
  }
  async member(): Promise<MemberState> {
    return JSON.parse(await Deno.readTextFile(this.dir + "/state.json"));
  }
  async edit(change: (s: MemberState) => void) {
    const s = await this.member();
    change(s);
    await Deno.writeTextFile(this.dir + "/state.json", JSON.stringify(s));
  }
  async has(name: string) {
    try {
      return (await Deno.lstat(this.root + "/" + name)).isFile;
    } catch {
      return false;
    }
  }
  read(name: string) {
    return Deno.readTextFile(this.root + "/" + name);
  }
  /** Record each operation, forward it over SSH, then apply test faults. */
  private tap(real: Remote, seam: DeliverSecret) {
    const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const around = async <T>(op: string, run: () => Promise<T>) => {
      await this.call(op);
      const result = await run();
      await this.after(op);
      this.fail(op);
      return result;
    };
    const ssh = <T>(op: string, run: () => Promise<T>) =>
      around(op, () => {
        this.sshCalls++;
        return run();
      });
    const remote: Remote = {
      verify: (target) => ssh("verify", () => real.verify(target)),
      exec: (target, argv, ms) => {
        check(argv[0] === this.dir + "/helper");
        this.logs.push(JSON.stringify(argv));
        return ssh(argv[2], async () => {
          const stdout = await real.exec(target, argv, ms);
          this.logs.push(stdout);
          return stdout;
        });
      },
      copy: (target, file, data, ms) => {
        check(file.path.startsWith(this.root + "/"));
        return ssh(
          "put:" + name(file.path),
          () => real.copy(target, file, data, ms),
        );
      },
    };
    const deliver: DeliverSecret = (target, file, data, ms) => {
      check(file.path.startsWith(this.root + "/"));
      return around(
        "put:" + name(file.path),
        () => seam(target, file, data, ms),
      );
    };
    return { remote, deliver };
  }
  async setup() {
    const { bench } = this;
    this.secrets = JSON.parse(await Deno.readTextFile(bench.secretsFile));
    await Deno.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const layout = {
      root: this.root,
      owner: this.target.user,
      helper: this.dir + "/helper",
    };
    await Deno.writeTextFile(
      layout.helper,
      "#!/bin/sh\nDENO_DIR='" + this.dir + "/deno' exec '" + bench.deno +
        "' run --quiet --no-config --no-lock --allow-all '" + bench.fixture +
        "' '" + this.dir + '\' "$@"\n',
      { mode: 0o700 },
    );
    const state: MemberState = {
      root: this.root,
      owner: layout.owner,
      unit,
      hubUrl: hub,
      version: release.version,
      principal,
      secretsFile: bench.secretsFile,
      guest: {
        arch: "x86_64",
        os: "linux",
        scope: null,
        binary: null,
        version: null,
        repo: false,
        workflow: null,
        behavior: null,
        service: null,
        client: "absent",
        configuredHub: null,
        running: false,
        link: "unjoined",
      },
      grants: [],
      accepted: false,
      issued: false,
      joinDigest: null,
      loseExchange: false,
      nativeJoin: null,
      badOwner: "",
      fault: "",
      alter: {},
      probes: 0,
      probePatch: {},
      probePatchOn: 0,
      instance: this.instance,
      started: this.started,
      link: {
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
      },
      replies: {},
      measure: null,
    };
    await Deno.writeTextFile(this.dir + "/state.json", JSON.stringify(state));
    const config = {
      simulated: true as const,
      expected: this.expected,
      target: this.target,
      layout,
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
    const { remote, deliver } = this.tap(
      bench.remote,
      harnessSeam(bench.keyFile, this.dir),
    );
    this.rig = {
      dir: this.dir + "/journal",
      config,
      now: () => now,
      remote,
      deliverSecret: deliver,
      withVerifiedTarget: async (expected, run) => {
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
      hub: async (origin, req) => {
        check(origin === hub && req.name === member);
        await this.call(req.op);
        this.logs.push(JSON.stringify(req));
        if (this.down) throw new Unavailable();
        const s = await this.member();
        let data;
        switch (req.op) {
          case "federation.member.get":
            data = {
              member: s.accepted ? this.record : null,
              now: iso(this.hubClock),
            };
            break;
          case "federation.token.list":
            data = {
              tokens: s.issued && !s.accepted
                ? [{ memberName: member, expiresAt: iso(now + 600000) }]
                : [],
            };
            break;
          case "federation.token.create": {
            check(!s.issued && req.duration === "10m");
            const joinDigest = await digest(this.secret("join"));
            await this.edit((m) => {
              m.issued = true;
              m.joinDigest = joinDigest;
            });
            this.fail(req.op);
            data = {
              token: { memberName: member, expiresAt: iso(now + 600000) },
              joinToken: this.secrets.join,
            };
            break;
          }
        }
        return { hub: "test-hub", data };
      },
    };
    await initializeSimulation(this.rig.dir, config);
  }
  async run(input: unknown = this.request) {
    const out = await bootstrap(input, { ...this.rig });
    this.logs.push(JSON.stringify(out));
    return out;
  }
  /** No sentinel is in anything the controller kept or said. */
  async scan() {
    const surface = [
      ...this.logs,
      JSON.stringify(this.rig.config),
      JSON.stringify(this.calls),
      await Deno.readTextFile(this.dir + "/state.json"),
    ];
    for await (const file of Deno.readDir(this.rig.dir)) {
      surface.push(await Deno.readTextFile(this.rig.dir + "/" + file.name));
    }
    for (const value of Object.values(this.secrets)) {
      assert(
        !surface.some((line) => line.includes(value)),
        "secret on captured surface",
      );
    }
  }
}

/** One fresh member and journal, reached at the target with `change`. */
export async function lab(
  bench: Bench,
  run: (l: Lab) => Promise<void>,
  change: Partial<SshTarget> = {},
) {
  const l = new Lab(bench, { ...bench.target, ...change });
  await l.setup();
  try {
    await run(l);
  } finally {
    await l.scan();
  }
}
