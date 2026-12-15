import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { agentExec, FRAME } from "../../_lib/host/noxagent.ts";
import { execFrames, fakeAgent, frame, resplit } from "./fakeagent_testing.ts";

const ARGV = [
  "/usr/local/bin/nox-gateway",
  "metrics",
  "--step",
  "5",
  "--top",
  "10",
];

Deno.test("agentExec: joins stdout across frames and reads, through a split character, past pings and stderr", async () => {
  const text = `{"note":"café ☃ ${"x".repeat(5000)}"}\n`;
  const bytes = new TextEncoder().encode(text);
  // Cut stdout inside the two-byte é, and again later; pings and stderr in between.
  const cutAt = bytes.indexOf(0xc3) + 1;
  const frames = [
    frame(FRAME.data, bytes.subarray(0, cutAt)),
    frame(FRAME.ping),
    frame(FRAME.stderr, "warming up\n"),
    frame(FRAME.data, bytes.subarray(cutAt, 3000)),
    frame(FRAME.ping),
    frame(FRAME.data, bytes.subarray(3000)),
    frame(FRAME.exit, JSON.stringify({ code: 0 })),
  ];
  // And deliver the bytes cut through frame headers, not on frame boundaries.
  const fa = await fakeAgent({
    exec: { chunks: resplit(frames, [3, 9, 20, 2000, 4100, 4103]) },
  });
  try {
    const r = await agentExec(fa.path, ARGV, {
      timeoutSeconds: 90,
      maxStdout: 1 << 20,
    });
    assertEquals(r.code, 0);
    assertEquals(r.timedOut, false);
    assertEquals(r.signal, null);
    assertEquals(new TextDecoder().decode(r.stdout), text);
    assertEquals(r.stderr, "warming up\n");
    assertEquals(fa.requests, [{ op: "exec", argv: ARGV, timeout: 90 }]);
  } finally {
    await fa.close();
  }
});

Deno.test("agentExec: a failed command's exit and stderr come back", async () => {
  const fa = await fakeAgent({
    exec: {
      chunks: [
        frame(FRAME.stderr, "nox-gateway: 503 Service Unavailable: busy\n"),
        frame(FRAME.exit, JSON.stringify({ code: 1 })),
      ],
    },
  });
  try {
    const r = await agentExec(fa.path, ARGV, {
      timeoutSeconds: 90,
      maxStdout: 1 << 20,
    });
    assertEquals(r.code, 1);
    assertEquals(r.stdout.length, 0);
    assertEquals(r.stderr, "nox-gateway: 503 Service Unavailable: busy\n");
  } finally {
    await fa.close();
  }
  const killed = await fakeAgent({
    exec: {
      chunks: [
        frame(
          FRAME.exit,
          JSON.stringify({ code: 137, signal: "killed", timedOut: true }),
        ),
      ],
    },
  });
  try {
    const r = await agentExec(killed.path, ARGV, {
      timeoutSeconds: 90,
      maxStdout: 1 << 20,
    });
    assertEquals([r.code, r.signal, r.timedOut], [137, "killed", true]);
  } finally {
    await killed.close();
  }
});

Deno.test("agentExec: stdout past maxStdout is refused", async () => {
  const fa = await fakeAgent({
    exec: { chunks: execFrames("y".repeat(100_000), { code: 0 }, 16 << 10) },
  });
  try {
    await assertRejects(
      () => agentExec(fa.path, ARGV, { timeoutSeconds: 90, maxStdout: 50_000 }),
      Error,
      "too large",
    );
  } finally {
    await fa.close();
  }
});

Deno.test("agentExec: a connection that ends before the exit frame is an error, not a short document", async () => {
  const fa = await fakeAgent({
    exec: { chunks: [frame(FRAME.data, '{"version":1,"http":[')] },
  });
  try {
    await assertRejects(
      () =>
        agentExec(fa.path, ARGV, { timeoutSeconds: 90, maxStdout: 1 << 20 }),
      Error,
      "closed the connection before nox-gateway metrics finished",
    );
  } finally {
    await fa.close();
  }
  // Cut inside a frame, too.
  const cut = await fakeAgent({
    exec: { chunks: [frame(FRAME.data, "abcdef").subarray(0, 7)] },
  });
  try {
    await assertRejects(
      () =>
        agentExec(cut.path, ARGV, { timeoutSeconds: 90, maxStdout: 1 << 20 }),
      Error,
      "closed the connection",
    );
  } finally {
    await cut.close();
  }
});

Deno.test("agentExec: a refused exec throws the agent's reason", async () => {
  const fa = await fakeAgent({
    exec: {
      reply: {
        ok: false,
        error:
          "start: fork/exec /usr/local/bin/nox-gateway: no such file or directory",
      },
    },
  });
  try {
    await assertRejects(
      () =>
        agentExec(fa.path, ARGV, { timeoutSeconds: 90, maxStdout: 1 << 20 }),
      Error,
      "nox-agent refused to run nox-gateway metrics: start: fork/exec /usr/local/bin/nox-gateway: no such file or directory",
    );
  } finally {
    await fa.close();
  }
});

Deno.test("agentExec: an agent that goes silent after accepting runs into the host's deadline", async () => {
  // It accepts and sends one frame, then nothing, with the socket held open (a rebooted guest).
  const fa = await fakeAgent({
    exec: { chunks: [frame(FRAME.data, "{")], then: "silent" },
  });
  try {
    const t0 = Date.now();
    await assertRejects(
      () =>
        agentExec(fa.path, ARGV, {
          timeoutSeconds: 90,
          maxStdout: 1 << 20,
          deadlineMs: 200,
        }),
      Error,
      "nox-agent didn't finish nox-gateway metrics in 0.2 s",
    );
    const took = Date.now() - t0;
    assert(took >= 150 && took < 5_000, `took ${took} ms`);
  } finally {
    await fa.close();
  }
});
