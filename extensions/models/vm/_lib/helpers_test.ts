import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult, Runner } from "../../_lib/host/exec.ts";
import { ensureArtifact } from "../../_lib/host/release.ts";
import {
  checkCaCert,
  checkHelperSource,
  chooseHelpers,
  DEFAULT_HELPER_SOURCE,
  HELPER_RELEASES,
  helperFile,
  helperPlan,
  HELPERS,
  type HelperSettings,
  helpersManagedElsewhere,
  installHelpers,
  LATEST_HELPER_VERSION,
  originOf,
  resolveHelperSource,
} from "./helpers.ts";
import { helperComponent } from "../host.ts";

const hex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (b: Uint8Array<ArrayBuffer>) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", b)));
const bytes = (s: string) => new TextEncoder().encode(s);

/**
 * A runner whose curl "downloads" from `served` (URL → bytes; anything else
 * fails like curl -f) and whose sha256sum hashes for real. Records curl's argv.
 */
function fakeNet(served: Record<string, Uint8Array>) {
  const curls: string[][] = [];
  const runner: Runner = {
    async run(cmd, args, opts): Promise<CommandResult> {
      if (cmd === "curl") {
        curls.push(args);
        const url = args.at(-1)!;
        const out = args[args.indexOf("-o") + 1];
        const body = served[url];
        if (!body) {
          const r = { code: 22, stdout: "", stderr: `404 ${url}` };
          if (opts?.allowFailure) return r;
          throw new Error(`curl: ${r.stderr}`);
        }
        await Deno.writeFile(out, body);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "sha256sum") {
        return {
          code: 0,
          stdout: `${await sha(await Deno.readFile(args[0]))}  ${args[0]}\n`,
          stderr: "",
        };
      }
      throw new Error(`unexpected command ${cmd}`);
    },
  };
  return { runner, curls };
}

const settings = (o: Partial<HelperSettings> = {}): HelperSettings => ({
  helperVersion: LATEST_HELPER_VERSION,
  helperSource: null,
  helperChecksums: null,
  helperCaCert: null,
  ...o,
});

Deno.test("helpers: every pinned release covers each helper on both arches", () => {
  assert(HELPER_RELEASES[LATEST_HELPER_VERSION]);
  for (const [v, rel] of Object.entries(HELPER_RELEASES)) {
    assert(/^[a-f0-9]{40}$/.test(rel.noxCommit), v);
    assert(/^go\d+\.\d+(\.\d+)?$/.test(rel.go), v);
    const want = HELPERS.flatMap((h) =>
      (["x86_64", "aarch64"] as const).map((a) => helperFile(h, a))
    ).sort();
    // A release may carry more (nox-gateway, the gateway package's); vm needs its own.
    const files = Object.keys(rel.sha256);
    for (const f of want) assert(files.includes(f), `${v}: ${f}`);
    for (const f of files) {
      assert(
        /^nox-(host|migrate|agent|gateway)-linux-(x86_64|aarch64)$/.test(f),
        f,
      );
    }
    for (const s of Object.values(rel.sha256)) assert(/^[a-f0-9]{64}$/.test(s));
  }
});

Deno.test("helpers: the plan fills the template and pins each file", () => {
  const plan = helperPlan({
    version: LATEST_HELPER_VERSION,
    template: DEFAULT_HELPER_SOURCE,
    arch: "x86_64",
  });
  assertEquals(plan.map((d) => d.helper), [...HELPERS]);
  assertEquals(
    plan[0].url,
    `https://github.com/ehazlett/swamp-extensions/releases/download/vm-helpers-${LATEST_HELPER_VERSION}/nox-host-linux-x86_64`,
  );
  assertEquals(
    plan[0].sha256,
    HELPER_RELEASES[LATEST_HELPER_VERSION].sha256["nox-host-linux-x86_64"],
  );
  assertEquals(plan.map((d) => d.dest), [
    "/opt/vm/nox-host/nox-host",
    "/opt/vm/nox-migrate/nox-migrate",
    "/opt/vm/nox-agent/nox-agent",
  ]);
});

Deno.test("helpers: a nox UI mirror serves them under its download paths", () => {
  const t = resolveHelperSource("nox:https://nox.example:7444/");
  assertEquals(
    t,
    "https://nox.example:7444/api/v1/agent/download/{kind}/{arch}",
  );
  const urls = helperPlan({
    version: LATEST_HELPER_VERSION,
    template: t,
    arch: "aarch64",
  }).map((d) => d.url);
  assertEquals(urls, [
    "https://nox.example:7444/api/v1/agent/download/host/aarch64",
    "https://nox.example:7444/api/v1/agent/download/migrate/aarch64",
    "https://nox.example:7444/api/v1/agent/download/guest/aarch64",
  ]);
  assertEquals(resolveHelperSource(""), DEFAULT_HELPER_SOURCE);
  assertEquals(resolveHelperSource("default"), DEFAULT_HELPER_SOURCE);
});

Deno.test("helpers: bad source templates are refused", () => {
  for (
    const bad of [
      "ftp://x/{helper}",
      "https://x/nox-host", // one URL for every file
      "https://x/{helper} y",
      "https://x/'{helper}'",
      "https://x/{helper}/{os}",
      "/local/{helper}",
    ]
  ) {
    assertThrows(() => checkHelperSource(bad), Error, undefined, bad);
  }
  checkHelperSource("http://mirror.lan/h/{version}/{helper}-{arch}");
});

Deno.test("helpers: an unpinned release needs checksums; given ones replace the pins", () => {
  assertThrows(
    () =>
      helperPlan({
        version: "mybuild-1",
        template: "https://m/{version}/{helper}-{arch}",
        arch: "x86_64",
      }),
    Error,
    "no checksum for nox-host-linux-x86_64",
  );
  const mine = {
    "nox-host-linux-x86_64": "a".repeat(64),
    "nox-migrate-linux-x86_64": "b".repeat(64),
  };
  // Two of three: still refused, naming the missing one.
  assertThrows(
    () =>
      helperPlan({
        version: "mybuild-1",
        template: "https://m/{version}/{helper}-{arch}",
        arch: "x86_64",
        checksums: mine,
      }),
    Error,
    "nox-agent-linux-x86_64",
  );
  // On a pinned release, given checksums win over the pins.
  const plan = helperPlan({
    version: LATEST_HELPER_VERSION,
    template: DEFAULT_HELPER_SOURCE,
    arch: "x86_64",
    checksums: mine,
  });
  assertEquals(plan.map((d) => d.sha256), [
    "a".repeat(64),
    "b".repeat(64),
    HELPER_RELEASES[LATEST_HELPER_VERSION].sha256["nox-agent-linux-x86_64"],
  ]);
  assertThrows(() =>
    helperPlan({
      version: "../etc",
      template: DEFAULT_HELPER_SOURCE,
      arch: "x86_64",
    })
  );
});

Deno.test("helpers: install keeps the source, upgrade moves to the newest pin but never off one's own", () => {
  const cfg = settings({ helperVersion: "0000.old" });
  // Unknown old label (not pinned): install and upgrade both keep it.
  assertEquals(chooseHelpers(cfg, {}, false).helperVersion, "0000.old");
  assertEquals(chooseHelpers(cfg, {}, true).helperVersion, "0000.old");
  assertEquals(
    chooseHelpers(settings(), {}, true).helperVersion,
    LATEST_HELPER_VERSION,
  );

  const nox = chooseHelpers(
    settings(),
    { helperSource: "nox:https://n:7444" },
    false,
  );
  assertEquals(
    nox.helperSource,
    "https://n:7444/api/v1/agent/download/{kind}/{arch}",
  );
  // Kept: an empty source later changes nothing.
  assertEquals(
    chooseHelpers(nox, { helperSource: "" }, true).helperSource,
    nox.helperSource,
  );

  const own = chooseHelpers(settings(), {
    helperSource: "https://m/{version}/{helper}-{arch}",
    helperChecksums: { "nox-host-linux-x86_64": "c".repeat(64) },
    helperVersion: "mine-2",
  }, false);
  assertEquals(own.helperVersion, "mine-2");
  assertEquals(chooseHelpers(own, {}, true), own);
  // 'default' goes back to the public release and drops one's own checksums.
  const back = chooseHelpers(own, {
    helperSource: "default",
    helperVersion: LATEST_HELPER_VERSION,
  }, false);
  assertEquals(back, {
    helperVersion: LATEST_HELPER_VERSION,
    helperSource: DEFAULT_HELPER_SOURCE,
    helperChecksums: null,
    helperCaCert: null,
  });
  assertThrows(() =>
    chooseHelpers(settings(), { helperSource: "https://x/static" }, false)
  );
});

Deno.test("helpers: nox-bootstrap keeps them unless a source was chosen", () => {
  assert(helpersManagedElsewhere(settings(), true));
  assert(!helpersManagedElsewhere(settings(), false));
  assert(
    !helpersManagedElsewhere(
      settings({ helperSource: DEFAULT_HELPER_SOURCE }),
      true,
    ),
  );
});

Deno.test("helpers: origins compare scheme, host and port", () => {
  assertEquals(
    originOf("https://Nox.example:7444/api/x"),
    "https://nox.example:7444",
  );
  assertEquals(originOf("https://n:7444{kind}"), "https://n:7444");
  assertEquals(originOf("nope"), null);
});

async function tempPlan(
  served: Record<string, Uint8Array>,
  override?: Record<string, string>,
) {
  const dir = await Deno.makeTempDir();
  const dests = Object.fromEntries(
    HELPERS.map((h) => [h, `${dir}/${h}/${h}`]),
  );
  const checksums: Record<string, string> = {};
  for (const h of HELPERS) {
    checksums[helperFile(h, "x86_64")] = await sha(bytes(`${h} good`));
  }
  const plan = helperPlan({
    version: "t-1",
    template: "https://m/{version}/{helper}-{arch}",
    arch: "x86_64",
    checksums: { ...checksums, ...override },
    dests,
  });
  return { dir, dests, plan, ...fakeNet(served) };
}

const goodServed = () =>
  Object.fromEntries(
    HELPERS.map((h) => [`https://m/t-1/${h}-x86_64`, bytes(`${h} good`)]),
  );

Deno.test("helpers: install puts verified files in place, then leaves them be", async () => {
  const t = await tempPlan(goodServed());
  try {
    const changed = await installHelpers(
      t.runner,
      t.plan,
      "/etc/nox-console-agent/ca.crt",
    );
    assertEquals(changed, HELPERS.map((h) => t.dests[h]));
    for (const h of HELPERS) {
      assertEquals(
        new TextDecoder().decode(await Deno.readFile(t.dests[h])),
        `${h} good`,
      );
      assertEquals((await Deno.stat(t.dests[h])).mode! & 0o777, 0o755);
    }
    // The mirror's CA reaches curl.
    assert(
      t.curls.every((a) =>
        a.includes("--cacert") && a.includes("/etc/nox-console-agent/ca.crt")
      ),
    );
    // Run again: nothing downloads.
    t.curls.length = 0;
    assertEquals(await installHelpers(t.runner, t.plan), []);
    assertEquals(t.curls.length, 0);
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("helpers: a checksum mismatch is refused and the old copy kept", async () => {
  const served = goodServed();
  served["https://m/t-1/nox-host-x86_64"] = bytes("nox-host tampered");
  const t = await tempPlan(served);
  try {
    await Deno.mkdir(`${t.dir}/nox-host`, { recursive: true });
    await Deno.writeFile(t.dests["nox-host"], bytes("nox-host old"));
    await assertRejects(
      () => installHelpers(t.runner, t.plan),
      Error,
      "checksum mismatch for https://m/t-1/nox-host-x86_64",
    );
    assertEquals(
      new TextDecoder().decode(await Deno.readFile(t.dests["nox-host"])),
      "nox-host old",
    );
    // No partial download is left beside it.
    const left = [];
    for await (const e of Deno.readDir(`${t.dir}/nox-host`)) left.push(e.name);
    assertEquals(left, ["nox-host"]);
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("ensureArtifact: two at once for one destination both succeed and leave only the verified file", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const dest = `${dir}/nox-gateway`;
    const art = { url: "https://m/gateway", sha256: await sha(bytes("good")) };
    const net = fakeNet({ [art.url]: bytes("good") });
    // Neither download returns before both are written: they always overlap.
    const both = Promise.withResolvers<void>();
    const tmps: string[] = [];
    const runner: Runner = {
      async run(cmd, args, opts) {
        const r = await net.runner.run(cmd, args, opts);
        if (cmd === "curl") {
          tmps.push(args[args.indexOf("-o") + 1]);
          if (tmps.length === 2) both.resolve();
          await both.promise;
        }
        return r;
      },
    };
    assertEquals(
      await Promise.all([
        ensureArtifact(runner, art, dest, 0o755),
        ensureArtifact(runner, art, dest, 0o755),
      ]),
      [true, true],
    );
    assertEquals(new Set(tmps).size, 2);
    assert(tmps.every((t) => t.startsWith(`${dest}.partial-`)), tmps.join());
    assertEquals(await Deno.readTextFile(dest), "good");
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
      "nox-gateway",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ensureArtifact: of two at once, the one with a wrong checksum throws and leaves the other's file and nothing else", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const dest = `${dir}/nox-gateway`;
    await Deno.writeTextFile(dest, "old");
    const good = { url: "https://m/good", sha256: await sha(bytes("good")) };
    const bad = { url: "https://m/bad", sha256: await sha(bytes("other")) };
    const net = fakeNet({
      [good.url]: bytes("good"),
      [bad.url]: bytes("tampered"),
    });
    // Both are written before either returns, and the good one goes on after the bad one is done.
    const both = Promise.withResolvers<void>();
    const badDone = Promise.withResolvers<void>();
    let curls = 0;
    const runner: Runner = {
      async run(cmd, args, opts) {
        const r = await net.runner.run(cmd, args, opts);
        if (cmd === "curl") {
          if (++curls === 2) both.resolve();
          await both.promise;
          if (args.at(-1) === good.url) await badDone.promise;
        }
        return r;
      },
    };
    const first = ensureArtifact(runner, good, dest, 0o755);
    await assertRejects(
      () => ensureArtifact(runner, bad, dest, 0o755).finally(badDone.resolve),
      Error,
      "checksum mismatch for https://m/bad",
    );
    assertEquals(await Deno.readTextFile(dest), "old");
    assertEquals(await first, true);
    assertEquals(await Deno.readTextFile(dest), "good");
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
      "nox-gateway",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("helpers: an unreachable source fails the install", async () => {
  const t = await tempPlan({});
  try {
    await assertRejects(() => installHelpers(t.runner, t.plan), Error, "404");
  } finally {
    await Deno.remove(t.dir, { recursive: true });
  }
});

Deno.test("host facts: each helper reads as pinned, another build or missing", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const rel = HELPER_RELEASES[LATEST_HELPER_VERSION].sha256;
    const paths = Object.fromEntries(HELPERS.map((h) => [h, `${dir}/${h}`]));
    await Deno.writeFile(paths["nox-host"], bytes("x"));
    await Deno.writeFile(paths["nox-migrate"], bytes("y"));
    const mine = {
      "nox-host-linux-x86_64": await sha(bytes("x")),
      "nox-migrate-linux-x86_64": rel["nox-migrate-linux-x86_64"],
      "nox-agent-linux-x86_64": rel["nox-agent-linux-x86_64"],
    };
    const c = await helperComponent(
      settings({ helperSource: DEFAULT_HELPER_SOURCE, helperChecksums: mine }),
      "x86_64",
      true,
      paths,
    );
    assertEquals(c.files, {
      "nox-host": "pinned",
      "nox-migrate": "other",
      "nox-agent": "missing",
    });
    assertEquals([c.managedBy, c.customChecksums, c.updateAvailable], [
      null,
      true,
      false,
    ]);
    const managed = await helperComponent(settings(), "x86_64", true, paths);
    assertEquals(managed.managedBy, "nox-bootstrap");
    assertEquals(managed.files["nox-host"], "other");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("helpers: a private CA is vetted, kept, and dropped with 'default'", () => {
  const pem =
    "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\nAAAA==\n-----END CERTIFICATE-----";
  const s = chooseHelpers(settings(), {
    helperSource: "https://mirror.lan/{helper}-{arch}",
    helperCaCert: pem,
  }, false);
  assertEquals(s.helperCaCert, pem + "\n");
  assertEquals(chooseHelpers(s, {}, true).helperCaCert, pem + "\n");
  assertEquals(
    chooseHelpers(s, { helperSource: "default" }, false).helperCaCert,
    null,
  );
  assertThrows(
    () => chooseHelpers(settings(), { helperCaCert: "not a cert" }, false),
    Error,
    "PEM",
  );
  assertThrows(() =>
    checkCaCert(
      pem + "\n-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----",
    )
  );
});
