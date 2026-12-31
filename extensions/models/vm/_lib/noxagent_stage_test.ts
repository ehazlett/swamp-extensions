import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import type { Runner } from "../../_lib/host/exec.ts";
import {
  agentBuildNumber,
  agentCheckAndStage,
  type AgentReply,
  type HostAgent,
  readHostAgent,
} from "../../_lib/host/noxagent.ts";
import { type FakeAgent, fakeAgent } from "./fakeagent_testing.ts";

const enc = new TextEncoder();
const sha = async (b: Uint8Array<ArrayBuffer>) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

/** A build's bytes, larger than one read from a socket. */
const HOST_BYTES = enc.encode("the host's nox-agent ".repeat(10_000));
const HOST_SHA = await sha(HOST_BYTES);
const VM_SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);
const HASH = "0123456789ab";
const numbered = (n: number) => `${n}-src-${HASH}`;
const UNNUMBERED = `src-${HASH}`;
const CAPS = ["exec", "apply", "unstage"];

const hostCopy = (version: string | null): HostAgent => ({
  bytes: HOST_BYTES,
  sha256: HOST_SHA,
  version,
});

/** Run f against a fake agent that answers hello with this and keeps what is staged. */
async function withAgent(
  hello: Partial<AgentReply>,
  f: (fa: FakeAgent, logs: string[]) => Promise<void>,
  staging = {},
) {
  const fa = await fakeAgent({
    hello: { ok: true, sha256: VM_SHA, caps: CAPS, ...hello },
    staging,
  });
  try {
    await f(fa, []);
  } finally {
    await fa.close();
  }
}

const logTo =
  (logs: string[]) => (msg: string, props: Record<string, unknown>) => {
    logs.push(msg.replace(/\{(\w+)\}/g, (_, k) => String(props[k])));
  };

const HELLO = { op: "hello" };
const STAGE = { op: "stage", size: HOST_BYTES.length, sha256: HOST_SHA };
const UNSTAGE = { op: "unstage", sha256: OTHER_SHA };

/** One row of the decision: what the VM runs, what the host has, and what a check then sends and records. */
interface Case {
  name: string;
  vm: string;
  /** The running agent's hash, when it is the host's. */
  vmSha?: string;
  host: HostAgent | null;
  staged?: string;
  caps?: string[];
  sends: Record<string, unknown>[];
  /** What the VM data has as staged afterwards. */
  after: string | null;
  current?: boolean;
}

const CASES: Case[] = [
  // AC-1: the VM's agent is newer.
  {
    name: "the host's number is lower",
    vm: numbered(2),
    host: hostCopy(numbered(1)),
    sends: [],
    after: null,
  },
  {
    name: "9 is lower than 10",
    vm: numbered(10),
    host: hostCopy(numbered(9)),
    sends: [],
    after: null,
  },
  {
    name: "only the VM's agent has a number",
    vm: numbered(1),
    host: hostCopy(UNNUMBERED),
    sends: [],
    after: null,
  },
  {
    name: "a dated version on the host is no number",
    vm: numbered(1),
    host: hostCopy("2026.12.30"),
    sends: [],
    after: null,
  },
  // AC-2: the host's copy is newer.
  {
    name: "the host's number is higher",
    vm: numbered(1),
    host: hostCopy(numbered(2)),
    sends: [STAGE],
    after: HOST_SHA,
  },
  {
    name: "10 is higher than 9",
    vm: numbered(9),
    host: hostCopy(numbered(10)),
    sends: [STAGE],
    after: HOST_SHA,
  },
  {
    name: "only the host's copy has a number",
    vm: UNNUMBERED,
    host: hostCopy(numbered(1)),
    sends: [STAGE],
    after: HOST_SHA,
  },
  {
    name: "a dated version in the VM is no number",
    vm: "2026.12.30",
    host: hostCopy(numbered(1)),
    sends: [STAGE],
    after: HOST_SHA,
  },
  {
    name: "the host's copy is newer and already staged",
    vm: numbered(1),
    host: hostCopy(numbered(2)),
    staged: HOST_SHA,
    sends: [],
    after: HOST_SHA,
  },
  {
    name: "the host's copy is newer and another build is staged",
    vm: numbered(1),
    host: hostCopy(numbered(2)),
    staged: OTHER_SHA,
    sends: [STAGE],
    after: HOST_SHA,
  },
  // AC-3: the VM runs the host's build.
  {
    name: "the same build, nothing staged",
    vm: numbered(1),
    vmSha: HOST_SHA,
    host: hostCopy(numbered(1)),
    sends: [],
    after: null,
    current: true,
  },
  {
    name: "the same build, another staged",
    vm: numbered(1),
    vmSha: HOST_SHA,
    host: hostCopy(numbered(1)),
    staged: OTHER_SHA,
    sends: [UNSTAGE],
    after: null,
    current: true,
  },
  {
    name: "the same build without a number, another staged",
    vm: UNNUMBERED,
    vmSha: HOST_SHA,
    host: hostCopy(UNNUMBERED),
    staged: OTHER_SHA,
    sends: [UNSTAGE],
    after: null,
    current: true,
  },
  // AC-4: the VM's agent is newer, and an older host staged something.
  {
    name: "a newer agent, the host's older copy staged",
    vm: numbered(2),
    host: hostCopy(numbered(1)),
    staged: HOST_SHA,
    sends: [{ op: "unstage", sha256: HOST_SHA }],
    after: null,
  },
  {
    name: "a numbered agent, an unnumbered copy, another build staged",
    vm: numbered(1),
    host: hostCopy(UNNUMBERED),
    staged: OTHER_SHA,
    sends: [UNSTAGE],
    after: null,
  },
  // AC-5: nothing orders them, or the host's copy can't be read.
  ...[undefined, OTHER_SHA].flatMap((staged): Case[] => {
    const kept = { staged, sends: [], after: staged ?? null };
    const s = staged ? "a build staged" : "nothing staged";
    return [
      {
        name: `neither has a number, ${s}`,
        vm: UNNUMBERED,
        host: hostCopy("dev"),
        ...kept,
      },
      {
        name: `the same number and other bytes, ${s}`,
        vm: numbered(3),
        host: hostCopy(numbered(3)),
        ...kept,
      },
      {
        name: `no host copy, ${s}`,
        vm: numbered(1),
        host: null,
        ...kept,
        current: true,
      },
      {
        name: `the host's copy can't say its version, ${s}`,
        vm: numbered(1),
        host: hostCopy(null),
        ...kept,
      },
      {
        name: `the VM's build can't say its version on the host, ${s}`,
        vm: numbered(1),
        vmSha: HOST_SHA,
        host: hostCopy(null),
        ...kept,
        current: true,
      },
    ];
  }),
  // AC-6: an agent from before unstage.
  {
    name: "a newer agent without the unstage cap keeps what is staged",
    vm: numbered(2),
    host: hostCopy(numbered(1)),
    staged: OTHER_SHA,
    caps: ["exec", "apply"],
    sends: [],
    after: OTHER_SHA,
  },
];

for (const c of CASES) {
  Deno.test(`agentCheckAndStage: ${c.name}`, async () => {
    await withAgent({
      version: c.vm,
      sha256: c.vmSha ?? VM_SHA,
      ...(c.staged ? { staged: c.staged } : {}),
      caps: c.caps ?? CAPS,
    }, async (fa, logs) => {
      const want = {
        version: c.vm,
        sha256: c.vmSha ?? VM_SHA,
        staged: c.after,
        current: c.current ?? false,
      };
      assertEquals(
        await agentCheckAndStage(fa.path, c.host, logTo(logs)),
        want,
      );
      assertEquals(fa.requests, [HELLO, ...c.sends]);
      assertEquals(logs.length, c.sends.length, logs.join("\n"));
      // The next check finds everything done, and says the same.
      assertEquals(
        await agentCheckAndStage(fa.path, c.host, logTo(logs)),
        want,
      );
      assertEquals(fa.requests, [HELLO, ...c.sends, HELLO]);
    });
  });
}

Deno.test("agentCheckAndStage: a refused unstage is logged, and the build still counts as staged", async () => {
  await withAgent({ version: numbered(2), staged: OTHER_SHA }, async (
    fa,
    logs,
  ) => {
    const r = await agentCheckAndStage(
      fa.path,
      hostCopy(numbered(1)),
      logTo(logs),
    );
    assertEquals(r?.staged, OTHER_SHA);
    assertEquals(fa.requests, [HELLO, UNSTAGE]);
    assertEquals(logs, [
      `Couldn't drop the staged nox-agent ${OTHER_SHA.slice(0, 12)}: no`,
    ]);
  }, { refuseUnstage: "no" });
});

Deno.test("agentCheckAndStage: a refused stage is logged, and what was staged stays", async () => {
  await withAgent({ version: numbered(1) }, async (fa, logs) => {
    const r = await agentCheckAndStage(
      fa.path,
      hostCopy(numbered(2)),
      logTo(logs),
    );
    assertEquals(r?.staged, null);
    assertEquals(fa.requests, [HELLO, STAGE]);
    assertEquals(logs, ["nox-agent refused the update: rolled back"]);
  }, { refuseStage: "rolled back" });
});

Deno.test("agentBuildNumber: only the exact form is a number", () => {
  assertEquals(agentBuildNumber(numbered(1)), 1n);
  assertEquals(agentBuildNumber(numbered(120)), 120n);
  assert(agentBuildNumber(numbered(10))! > agentBuildNumber(numbered(9))!);
  for (
    const v of [
      "",
      "dev",
      UNNUMBERED,
      "2026.12.30",
      "2026.12.30.1",
      "2026",
      `0-src-${HASH}`,
      `01-src-${HASH}`,
      `-1-src-${HASH}`,
      `1-src-${HASH}0`,
      `1-src-${HASH.slice(1)}`,
      `1-src-${HASH.toUpperCase()}`,
      `1-src-${HASH}\n`,
      ` 1-src-${HASH}`,
      `1-src-${HASH}-dirty`,
      `2026.12.30-src-${HASH}`,
    ]
  ) assertEquals(agentBuildNumber(v), null, JSON.stringify(v));
});

/** Run f with a directory that holds the host's copy. */
async function withCopy(f: (path: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "hostagent" });
  try {
    await Deno.writeFile(`${dir}/nox-agent`, HOST_BYTES);
    await f(`${dir}/nox-agent`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A runner whose `version` answers with what f gives (or throws). */
const saying = (f: () => string | Promise<string>): Runner => ({
  run: async (_cmd, args) => {
    assertEquals(args, ["version"]);
    return { code: 0, stdout: await f(), stderr: "" };
  },
});

/** Another update on the host: a new file renamed over the copy. */
async function replace(path: string, body: Uint8Array) {
  await Deno.writeFile(`${path}.new`, body);
  await Deno.rename(`${path}.new`, path);
}

Deno.test("readHostAgent: the copy's bytes, hash and version", async () => {
  await withCopy(async (path) => {
    const logs: string[] = [];
    assertEquals(
      await readHostAgent(saying(() => numbered(4) + "\n"), path, logTo(logs)),
      { bytes: HOST_BYTES, sha256: HOST_SHA, version: numbered(4) },
    );
    assertEquals(logs, []);
  });
});

Deno.test("readHostAgent: no copy is null, and nothing to log", async () => {
  await withCopy(async (path) => {
    const logs: string[] = [];
    const runner = saying(() => numbered(4));
    assertEquals(
      await readHostAgent(runner, `${path}-missing`, logTo(logs)),
      null,
    );
    assertEquals(logs, []);
  });
});

Deno.test("readHostAgent: a copy replaced while its version is read is read again, so version and bytes are one file's", async () => {
  await withCopy(async (path) => {
    let n = 0;
    const second = enc.encode("the second build");
    const runner = saying(async () => {
      if (++n === 1) await replace(path, second);
      return numbered(n);
    });
    assertEquals(await readHostAgent(runner, path, logTo([])), {
      bytes: second,
      sha256: await sha(second),
      version: numbered(2),
    });
  });
});

Deno.test("readHostAgent: a copy that keeps being replaced is null after 5 tries, and a check then sends nothing", async () => {
  await withCopy(async (path) => {
    let n = 0;
    const logs: string[] = [];
    const runner = saying(async () => {
      await replace(path, enc.encode(`build ${++n}`));
      return numbered(9);
    });
    const host = await readHostAgent(runner, path, logTo(logs));
    assertEquals(host, null);
    assertEquals(n, 5);
    assertEquals(logs.length, 1);
    await withAgent(
      { version: numbered(1), staged: OTHER_SHA },
      async (fa) => {
        const r = await agentCheckAndStage(fa.path, host, logTo([]));
        assertEquals(r?.staged, OTHER_SHA);
        assertEquals(fa.requests, [HELLO]);
      },
    );
  });
});

for (
  const [name, runner] of [
    ["fails", saying(() => Promise.reject(new Error("exited 1")))],
    ["prints nothing", saying(() => "\n")],
  ] as const
) {
  Deno.test(`readHostAgent: when version ${name} the copy has no version (not: no number), and a check sends nothing`, async () => {
    await withCopy(async (path) => {
      const logs: string[] = [];
      const host = await readHostAgent(runner, path, logTo(logs));
      assertEquals(host, {
        bytes: HOST_BYTES,
        sha256: HOST_SHA,
        version: null,
      });
      assertEquals(logs.length, 1);
      await withAgent(
        { version: numbered(1), staged: OTHER_SHA },
        async (fa) => {
          const r = await agentCheckAndStage(fa.path, host, logTo([]));
          assertEquals(r?.staged, OTHER_SHA);
          assertEquals(fa.requests, [HELLO]);
        },
      );
    });
  });
}
