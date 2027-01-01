import {
  assertAlmostEquals,
  assertEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import { type CommandResult, CommandTimeout } from "../../_lib/command.ts";
import { type Sample, SampleSchema } from "../../_lib/sample.ts";
import { type Host, parsePing, pingArgs } from "./collect.ts";
import { model } from "./ping.ts";

// --- fixtures: real output formats, with documentation addresses ---------

const LINUX = `PING a.example.com (192.0.2.10) 56(84) bytes of data.
64 bytes from 192.0.2.10: icmp_seq=1 ttl=64 time=0.186 ms

--- a.example.com ping statistics ---
10 packets transmitted, 7 received, 30% packet loss, time 1816ms
rtt min/avg/max/mdev = 0.172/0.181/0.250/0.004 ms
`;
const LINUX_DOWN = `PING 192.0.2.1 (192.0.2.1) 56(84) bytes of data.

--- 192.0.2.1 ping statistics ---
10 packets transmitted, 0 received, 100% packet loss, time 1804ms

`;
const LINUX_UNREACHABLE = LINUX_DOWN.replace(
  "0 received,",
  "0 received, +10 errors,",
);
const MAC = `PING a.example.com (192.0.2.10): 56 data bytes
64 bytes from 192.0.2.10: icmp_seq=0 ttl=64 time=0.705 ms

--- a.example.com ping statistics ---
10 packets transmitted, 10 packets received, 0.0% packet loss
round-trip min/avg/max/stddev = 0.705/0.757/0.889/0.068 ms
`;
const MAC_DUPLICATES = MAC.replace(
  "10 packets received,",
  "10 packets received, +2 duplicates,",
);
const BUSYBOX = `--- a.example.com ping statistics ---
4 packets transmitted, 3 packets received, 25% packet loss
round-trip min/avg/max = 1.000/2.000/3.000 ms
`;

const out = (stdout: string, code = 0, stderr = ""): CommandResult => ({
  code,
  stdout,
  stderr,
});

async function sample(
  outcomes: Record<string, CommandResult | Error>,
  args: Record<string, unknown> = {},
  os = "linux",
) {
  const calls: { args: string[]; timeoutMs: number }[] = [];
  let running = 0;
  let most = 0;
  const host: Host = {
    os,
    now: () => new Date("2027-01-01T00:00:00Z"),
    run: async (cmd, a, timeoutMs) => {
      assertEquals(cmd, "ping");
      calls.push({ args: a, timeoutMs });
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      const o = outcomes[a.at(-1)!.replace(/\.example\.com$/, "")];
      if (o instanceof Error) throw o;
      return o;
    },
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: model.globalArguments.parse({
      target: "web servers",
      hosts: Object.keys(outcomes),
      domain: "example.com",
      ...args,
    }),
    methodName: "sample",
  });
  await model.methods.sample.execute({ _host: host }, context);
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.name), ["web-servers"]);
  return { s: SampleSchema.parse(written[0].data) as Sample, calls, most };
}

const states = (s: Sample) => s.status?.map((x) => [x.labels?.host, x.state]);
const loss = (s: Sample) =>
  s.metrics.filter((m) => m.name === "ping.packet_loss")
    .map((m) => [m.labels?.host, Math.round(m.value * 100)]);

// --- parsing -------------------------------------------------------------

Deno.test("parsePing reads Linux, macOS and BusyBox", () => {
  const linux = parsePing(LINUX)!;
  assertEquals([linux.sent, linux.received], [10, 7]);
  assertAlmostEquals(linux.rtt!.avg, 0.000181, 1e-9);
  assertAlmostEquals(linux.rtt!.max, 0.00025, 1e-9);
  const mac = parsePing(MAC)!;
  assertEquals([mac.sent, mac.received], [10, 10]);
  assertAlmostEquals(mac.rtt!.avg, 0.000757, 1e-9);
  const busybox = parsePing(BUSYBOX)!;
  assertEquals([busybox.sent, busybox.received], [4, 3]);
  assertAlmostEquals(busybox.rtt!.max, 0.003, 1e-9);
});

Deno.test("parsePing counts neither duplicates nor errors as replies", () => {
  assertEquals(parsePing(MAC_DUPLICATES)?.received, 10);
  assertEquals(parsePing(LINUX_UNREACHABLE), { sent: 10, received: 0 });
});

Deno.test("parsePing has no result without statistics, or when nothing was sent", () => {
  assertEquals(parsePing(""), undefined);
  assertEquals(
    parsePing("0 packets transmitted, 0 received, +1 errors"),
    undefined,
  );
});

Deno.test("pingArgs gives the reply timeout in each platform's unit", () => {
  const o = { count: 20, intervalMs: 500, replyTimeoutMs: 1500 };
  assertEquals(
    pingArgs("linux", "192.0.2.1", o).join(" "),
    "-n -c 20 -i 0.5 -W 2 192.0.2.1",
  );
  assertEquals(
    pingArgs("darwin", "192.0.2.1", o).join(" "),
    "-n -c 20 -i 0.5 -W 1500 192.0.2.1",
  );
});

// --- the sample ----------------------------------------------------------

Deno.test("sample records loss and round trip of every host that answers", async () => {
  const { s, calls } = await sample({ a: out(LINUX), b: out(MAC) });
  assertEquals(s.probe, "@ehazlett/probe/ping");
  assertEquals(s.target, "web servers");
  assertEquals(states(s), [["a", "ok"], ["b", "ok"]]);
  assertEquals(s.status?.[0].detail, "7 of 10 replies from a.example.com");
  assertEquals(loss(s), [["a", 30], ["b", 0]]);
  assertEquals(
    s.metrics.filter((m) => m.labels?.host === "a").map((m) => m.name),
    ["ping.packet_loss", "ping.rtt.avg", "ping.rtt.max"],
  );
  assertEquals(s.errors, undefined);
  // Sending, the last reply and a slow name lookup.
  assertEquals(calls[0].timeoutMs, 10 * 200 + 2000 + 10_000);
});

Deno.test("loss reaches the limit it is compared with", async () => {
  for (const [received, expected] of [[18, 0.1], [16, 0.2], [10, 0.5]]) {
    const { s } = await sample({
      a: out(`20 packets transmitted, ${received} received, x% packet loss\n`),
    });
    assertEquals(s.metrics[0].value, expected);
  }
});

Deno.test("a host that doesn't answer is crit, without a loss of its own", async () => {
  const { s } = await sample({
    down: out(LINUX_DOWN, 1),
    unreachable: out(LINUX_UNREACHABLE, 1),
  });
  assertEquals(states(s), [["down", "crit"], ["unreachable", "crit"]]);
  assertEquals(s.metrics, []);
  assertEquals(s.errors, undefined);
});

Deno.test("a host that could not be pinged is unknown, and the sample partial", async () => {
  const { s } = await sample({
    a: out(LINUX),
    nowhere: out("", 2, "ping: nowhere.example.com: Name not known\n"),
    hung: new CommandTimeout("ping timed out after 14000ms", false),
    silent: out("", 3),
  });
  assertEquals(states(s), [
    ["a", "ok"],
    ["nowhere", "unknown"],
    ["hung", "unknown"],
    ["silent", "unknown"],
  ]);
  assertEquals(s.errors, [
    "nowhere: nowhere.example.com: Name not known",
    "hung: ping timed out after 14000ms",
    "silent: ping exited 3 without a result",
  ]);
  assertEquals(loss(s), [["a", 30]]);
});

Deno.test("without a ping command the method fails and writes nothing", async () => {
  await assertRejects(
    () => sample({ a: out(LINUX), b: new Deno.errors.NotFound("ping") }),
    Deno.errors.NotFound,
  );
});

Deno.test("sample refuses an unsupported platform", async () => {
  await assertRejects(
    () => sample({ a: out(LINUX) }, {}, "windows"),
    Error,
    "unsupported platform",
  );
});

Deno.test("sample pings at most `concurrency` hosts at once, and keeps their order", async () => {
  const hosts = ["a", "b", "c", "d", "e"];
  const { s, most } = await sample(
    Object.fromEntries(hosts.map((h) => [h, out(MAC)])),
    { concurrency: 2 },
  );
  assertEquals(most, 2);
  assertEquals(s.status?.map((x) => x.labels?.host), hosts);
});

Deno.test("arguments refuse options, duplicates, no hosts and a flood", () => {
  const ok = (a: Record<string, unknown>) =>
    model.globalArguments.safeParse({ target: "t", hosts: ["a"], ...a })
      .success;
  assertEquals(ok({}), true);
  assertEquals(ok({ hosts: ["192.0.2.1", "a-1.example.com"] }), true);
  assertEquals(ok({ hosts: ["-f"] }), false);
  assertEquals(ok({ hosts: ["a b"] }), false);
  assertEquals(ok({ hosts: ["a", "a"] }), false);
  assertEquals(ok({ hosts: [] }), false);
  assertEquals(ok({ domain: "-x" }), false);
  assertEquals(ok({ intervalMs: 10 }), false);
});
