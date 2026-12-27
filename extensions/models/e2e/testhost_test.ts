import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import type { Runner } from "../_lib/host/exec.ts";
import {
  BACKEND_BODY,
  behavior,
  BREAK_MARKER,
  breakPath,
  clientOutcome,
  GUEST_PING,
  hostPort,
  isolateRuleset,
  pingRtt,
  pingSummary,
  requestComplete,
  resetBlockers,
  resetOldLayout,
  samePids,
  startBackend,
} from "./testhost.ts";

const linux = Deno.build.os === "linux";

class FakeRunner implements Runner {
  calls: string[] = [];
  constructor(
    private answer: (line: string) => { code: number; stdout: string } =
      () => ({
        code: 0,
        stdout: "",
      }),
  ) {}
  run(cmd: string, args: string[], opts: { stdin?: string } = {}) {
    const line = [cmd, ...args].join(" ");
    this.calls.push(opts.stdin ? `${line} <<${opts.stdin}` : line);
    const a = this.answer(line);
    return Promise.resolve({ code: a.code, stdout: a.stdout, stderr: "" });
  }
}

function ctx(
  root: string,
  runner: Runner,
  extra: Record<string, unknown> = {},
) {
  const store = new Map<string, Record<string, unknown>>();
  return {
    store,
    c: {
      globalArgs: {},
      definition: { name: "testhost-h1" },
      logger: { info() {} },
      writeResource: (
        _s: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        store.set(name, data);
        return Promise.resolve({ name });
      },
      readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
      _runner: runner,
      _root: root,
      ...extra,
    },
  };
}

Deno.test("testhost: URLs to host and port", () => {
  assertEquals(hostPort("https://nox.example.test:7444/x"), {
    host: "nox.example.test",
    port: 7444,
  });
  assertEquals(hostPort("https://nox.example"), {
    host: "nox.example",
    port: 443,
  });
  assertEquals(hostPort("http://10.0.0.1"), { host: "10.0.0.1", port: 80 });
});

Deno.test("testhost: ping summaries", () => {
  assertEquals(
    pingSummary(
      "64 bytes from 10.0.0.2\n--- 10.0.0.2 ping statistics ---\n120 packets transmitted, 118 received, 1.6% packet loss, time 24000ms\n",
    ),
    { transmitted: 120, received: 118 },
  );
  assertEquals(pingSummary("64 bytes from 10.0.0.2"), null);
});

Deno.test("testhost: the same VMM processes, and only with every VM running", () => {
  const a = { x: { pid: 10 }, y: { pid: 11 } };
  assert(samePids(a, { x: { pid: 10 }, y: { pid: 11 } }));
  assert(!samePids(a, { x: { pid: 10 }, y: { pid: 12 } }));
  assert(!samePids({ x: { pid: 0 } }, { x: { pid: 0 } }));
  assert(!samePids({}, {}));
});

Deno.test("testhost: the isolate ruleset replaces its own table whole", () => {
  const r = isolateRuleset(["192.0.2.60", "192.0.2.61"]);
  assert(
    r.startsWith("table inet e2e_nonox {}\ndelete table inet e2e_nonox\n"),
  );
  assert(r.includes("ip daddr { 192.0.2.60, 192.0.2.61 } reject"));
  assert(r.includes("hook output"));
});

Deno.test({
  name:
    "testhost: noxCheck says nox-free only without nox's agents and with no URL answering",
  ignore: !linux,
  fn: async () => {
    const root = await Deno.makeTempDir();
    const r = new FakeRunner(() => ({ code: 1, stdout: "" }));
    const reach = new Set(["nox.example.test"]);
    const { c, store } = ctx(root, r, {
      _connect: (h: string) =>
        Promise.resolve(reach.has(h) ? null : "connection refused"),
    });
    await behavior.methods.noxCheck.execute(
      { urls: ["https://nox.example.test:7444"] },
      c,
    );
    assertEquals(store.get("nox")?.noxFree, false);
    reach.clear();
    await behavior.methods.noxCheck.execute(
      { urls: ["https://nox.example.test:7444"] },
      c,
    );
    assertEquals(store.get("nox")?.noxFree, true);
    await Deno.mkdir(`${root}/etc/nox-console-agent`, { recursive: true });
    await behavior.methods.noxCheck.execute({ urls: [] }, c);
    assertEquals(store.get("nox")?.consoleAgent, true);
    assertEquals(store.get("nox")?.noxFree, false);
    await Deno.remove(root, { recursive: true });
  },
});

Deno.test({
  name:
    "testhost: isolate loads the table for the resolved addresses; release deletes it",
  ignore: !linux,
  fn: async () => {
    const r = new FakeRunner();
    const { c, store } = ctx("", r, {
      _resolve: () => Promise.resolve(["192.0.2.60"]),
    });
    await behavior.methods.isolate.execute(
      { urls: ["https://nox.example.test:7444"] },
      c,
    );
    assert(r.calls[0].startsWith("nft -f - <<"));
    assert(r.calls[0].includes("192.0.2.60"));
    assertEquals(store.get("isolate")?.active, true);
    await behavior.methods.release.execute({}, c);
    assert(r.calls.includes("nft delete table inet e2e_nonox"));
    assertEquals(store.get("isolate")?.active, false);
  },
});

Deno.test({
  name:
    "testhost: breakMove puts its file where the network's new drop-in dir goes; unbreakMove removes only its own",
  ignore: !linux,
  fn: async () => {
    const root = await Deno.makeTempDir();
    await Deno.mkdir(`${root}/etc/systemd/system`, { recursive: true });
    const { c } = ctx(root, new FakeRunner());
    const p = `${root}${breakPath("e2e-abcdefgh")}`;
    await behavior.methods.breakMove.execute({ network: "e2e-abcdefgh" }, c);
    assertEquals(await Deno.readTextFile(p), BREAK_MARKER);
    // Whatever writes the drop-in now fails.
    await assertRejects(() => Deno.mkdir(p, { recursive: true }));
    await assertRejects(() =>
      behavior.methods.breakMove.execute({ network: "e2e-abcdefgh" }, c)
    );
    await behavior.methods.unbreakMove.execute({ network: "e2e-abcdefgh" }, c);
    assertEquals(await Deno.lstat(p).catch(() => null), null);
    await Deno.writeTextFile(p, "someone else's\n");
    await assertRejects(() =>
      behavior.methods.unbreakMove.execute({ network: "e2e-abcdefgh" }, c)
    );
    await Deno.remove(root, { recursive: true });
  },
});

async function movedHost(root: string) {
  await Deno.mkdir(`${root}/var/lib/vm/images`, { recursive: true });
  await Deno.mkdir(`${root}/var/lib/vm/vms`, { recursive: true });
  await Deno.mkdir(`${root}/opt/vm/nox-host`, { recursive: true });
  await Deno.mkdir(`${root}/etc/sysctl.d`, { recursive: true });
  await Deno.mkdir(`${root}/etc/systemd/system`, { recursive: true });
  await Deno.symlink(`${root}/var/lib/vm`, `${root}/var/lib/nox`);
  await Deno.symlink(`${root}/opt/vm`, `${root}/opt/nox`);
  await Deno.writeTextFile(`${root}/etc/sysctl.d/90-vm.conf`, "x\n");
  await Deno.writeTextFile(`${root}/etc/systemd/system/vm@.service`, "x\n");
  await Deno.writeTextFile(
    `${root}/var/lib/vm/host.json`,
    JSON.stringify({ storageDir: "/var/lib/vm" }),
  );
}

Deno.test({
  name: "testhost: resetOldLayout refuses a host with VMs or networks",
  ignore: !linux,
  fn: async () => {
    const root = await Deno.makeTempDir();
    await movedHost(root);
    await Deno.mkdir(`${root}/etc/systemd/system/nox-vm@a.service.d`);
    await Deno.mkdir(`${root}/var/lib/vm/networks/lan`, { recursive: true });
    assertEquals(await resetBlockers(root), [
      "VM unit nox-vm@a.service.d",
      "network dir /var/lib/vm/networks/lan",
    ]);
    const { c } = ctx(root, new FakeRunner());
    await assertRejects(
      () => behavior.methods.resetOldLayout.execute({}, c),
      Error,
      "not resetting",
    );
    await Deno.remove(root, { recursive: true });
  },
});

Deno.test({
  name:
    "testhost: resetOldLayout puts an empty moved host back on its old names",
  ignore: !linux,
  fn: async () => {
    const root = await Deno.makeTempDir();
    await movedHost(root);
    assertEquals(await resetBlockers(root), []);
    const moved = await resetOldLayout(root);
    assertEquals(moved, [
      "/var/lib/vm → /var/lib/nox",
      "/opt/vm → /opt/nox",
      "/etc/sysctl.d/90-vm.conf → 90-nox.conf",
      "host.json storageDir → /var/lib/nox",
      "vm@.service removed",
    ]);
    assert((await Deno.lstat(`${root}/var/lib/nox`)).isDirectory);
    assertEquals(
      await Deno.lstat(`${root}/var/lib/vm`).catch(() => null),
      null,
    );
    assert((await Deno.lstat(`${root}/opt/nox/nox-host`)).isDirectory);
    // Again: nothing to do.
    assertEquals(await resetOldLayout(root), []);
    await Deno.remove(root, { recursive: true });
  },
});

Deno.test("testhost: ping rtt lines (iputils and busybox)", () => {
  assertEquals(
    pingRtt(
      "--- 10.0.0.2 ping statistics ---\n100 packets transmitted, 90 received, 10% packet loss, time 5000ms\nrtt min/avg/max/mdev = 100.123/104.5/120.9/3.25 ms\n",
    ),
    { min: 100.123, avg: 104.5, max: 120.9, mdev: 3.25 },
  );
  assertEquals(
    pingRtt("round-trip min/avg/max = 0.1/0.2/0.3 ms"),
    { min: 0.1, avg: 0.2, max: 0.3, mdev: 0 },
  );
  assertEquals(pingRtt("1 packets transmitted, 0 received"), null);
});

Deno.test({
  name:
    "testhost: probe waits for the guest's first reply, then records loss and rtt; a guest that never answers fails",
  ignore: !linux,
  fn: async () => {
    let tries = 0;
    const r = new FakeRunner((line) => {
      if (line.includes("-c 1 ")) {
        return { code: ++tries >= 3 ? 0 : 1, stdout: "" };
      }
      return {
        code: 1,
        stdout:
          "200 packets transmitted, 181 received, 9.5% packet loss, time 10s\nrtt min/avg/max/mdev = 98.1/101.2/130.4/4.4 ms\n",
      };
    });
    const { c, store } = ctx("", r, { _sleep: () => Promise.resolve() });
    const run = (args: Record<string, unknown>) =>
      // deno-lint-ignore no-explicit-any
      (behavior.methods.probe.execute as any)(
        {
          count: 200,
          interval: 0.05,
          waitSeconds: 5,
          ...args,
        },
        c,
      );
    await run({ name: "shaped", ip: "10.233.0.2" });
    const p = store.get("probe-shaped")!;
    assertEquals(
      [p.transmitted, p.received, p.lossPct, p.rttAvgMs, p.rttMdevMs],
      [200, 181, 9.5, 101.2, 4.4],
    );
    assert(
      r.calls.includes("ping -n -q -c 200 -i 0.05 -W 2 10.233.0.2"),
      r.calls.join("\n"),
    );
    tries = -100;
    await assertRejects(
      () => run({ name: "gone", ip: "10.233.0.9", waitSeconds: 2 }),
      Error,
      "didn't answer a ping in 2 s",
    );
  },
});

Deno.test({
  name:
    "testhost: probe with vsockSocket pings from inside the guest through its nox-agent (waiting while the agent doesn't answer yet)",
  ignore: !linux,
  fn: async () => {
    const r = new FakeRunner(() => ({ code: 0, stdout: "" }));
    const calls: { sock: string; argv: string[]; timeout: number }[] = [];
    let tries = 0;
    const exec = (
      sock: string,
      argv: string[],
      o: { timeoutSeconds: number },
    ) => {
      calls.push({ sock, argv, timeout: o.timeoutSeconds });
      if (argv.includes("1")) {
        if (++tries === 1) {
          return Promise.reject(new Error("vsock handshake: no"));
        }
        return Promise.resolve({
          code: tries >= 3 ? 0 : 1,
          signal: null,
          timedOut: false,
          error: null,
          stdout: new Uint8Array(),
          stderr: "",
        });
      }
      return Promise.resolve({
        code: 0,
        signal: null,
        timedOut: false,
        error: null,
        stdout: new TextEncoder().encode(
          "100 packets transmitted, 100 received, 0% packet loss, time 5s\nrtt min/avg/max/mdev = 200.1/201.0/203.4/0.4 ms\n",
        ),
        stderr: "",
      });
    };
    const { c, store } = ctx("", r, {
      _sleep: () => Promise.resolve(),
      _exec: exec,
    });
    // deno-lint-ignore no-explicit-any
    await (behavior.methods.probe.execute as any)({
      name: "a-to-b",
      ip: "10.233.0.3",
      count: 100,
      interval: 0.05,
      waitSeconds: 5,
      vsockSocket: "/run/vm/a/vsock.sock",
    }, c);
    const p = store.get("probe-a-to-b")!;
    assertEquals([p.from, p.lossPct, p.rttAvgMs], ["guest", 0, 201.0]);
    assertEquals(r.calls, [], "nothing pinged from the host");
    assertEquals(calls.length, 4);
    assert(calls.every((x) => x.sock === "/run/vm/a/vsock.sock"));
    assertEquals(calls[3].argv, [
      "python3",
      "-c",
      GUEST_PING,
      "10.233.0.3",
      "100",
      "0.05",
      "2",
    ], "the guest has no ping: python3's ICMP echo");
    assertEquals(calls[3].timeout, 37);
  },
});

Deno.test("testhost: a refusal is the edge's own answer, never a failure to connect", () => {
  const ok = `${BACKEND_BODY}\n200`;
  assertEquals(clientOutcome("https", 0, ok), "served");
  assertEquals(clientOutcome("tcp", 0, ok), "served");
  assertEquals(clientOutcome("https", 0, "Forbidden\n\n403"), "refused");
  assertEquals(clientOutcome("tcp", 52, "\n000"), "refused");
  assertEquals(clientOutcome("tcp", 56, "\n000"), "refused");
  // The edge is down, times out, or its backend is: not a refusal.
  assertEquals(clientOutcome("https", 7, "\n000"), "failed");
  assertEquals(clientOutcome("https", 52, "\n000"), "failed");
  assertEquals(clientOutcome("tcp", 7, "\n000"), "failed");
  assertEquals(clientOutcome("tcp", 28, "\n000"), "failed");
  assertEquals(clientOutcome("https", 0, "Bad Gateway\n502"), "failed");
  // A 200 that isn't the backend's.
  assertEquals(clientOutcome("https", 0, "hello\n200"), "failed");
});

Deno.test("testhost: the backend answers with and without a PROXY v2 header", async () => {
  const b = startBackend(0);
  try {
    const head = new TextEncoder().encode("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    const sig = [13, 10, 13, 10, 0, 13, 10, 81, 85, 73, 84, 10];
    const proxy = new Uint8Array([
      ...sig,
      0x21,
      0x11,
      0,
      12,
      ...[127, 0, 0, 2, 127, 0, 0, 1, 1, 2, 3, 4],
      ...head,
    ]);
    // The signature itself holds a blank line: it isn't the end of the request.
    assertEquals(requestComplete(proxy.slice(0, 12)), false);
    assertEquals(requestComplete(proxy.slice(0, 28)), false);
    assertEquals(requestComplete(proxy), true);
    for (const sent of [head, proxy]) {
      const c = await Deno.connect({ hostname: "127.0.0.1", port: b.port });
      await c.write(sent);
      const got = await new Response(c.readable).text();
      assert(got.startsWith("HTTP/1.1 200 OK"), got);
      assert(got.endsWith(BACKEND_BODY), got);
    }
  } finally {
    b.stop();
  }
});

Deno.test({
  name: "testhost: clients asks from every source and records each outcome",
  ignore: !linux,
  fn: async () => {
    const r = new FakeRunner((line) => {
      const inside = line.includes("--interface 127.0.0.2 ");
      if (inside) return { code: 0, stdout: `${BACKEND_BODY}\n200` };
      return line.includes("https://")
        ? { code: 0, stdout: "Forbidden\n403" }
        : { code: 52, stdout: "\n000" };
    });
    const { c, store } = ctx("", r);
    await behavior.methods.clients.execute({
      name: "subnet",
      sources: ["127.0.0.2", "127.0.0.4"],
      hosts: ["a.e2e.internal", "b.e2e.internal"],
      httpsPort: 8443,
      tcpPort: 32601,
      backendPort: 0,
    }, c);
    const got = (store.get("clients-subnet")!.results as {
      source: string;
      https: Record<string, string>;
      tcp: string;
    }[]).map((x) => [x.source, ...Object.values(x.https), x.tcp]);
    assertEquals(got, [
      ["127.0.0.2", "served", "served", "served"],
      ["127.0.0.4", "refused", "refused", "refused"],
    ]);
    assertEquals(r.calls.length, 6);
  },
});
