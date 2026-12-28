import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult, Runner } from "../../_lib/host/exec.ts";
import { hostArch } from "../../_lib/host/components.ts";
import { hostFiles } from "./hostfiles_testing.ts";
import { isDebianFamily, packagesFor, parseOsRelease } from "./install.ts";
import {
  chPaths,
  CLOUD_HYPERVISOR,
  DEFAULT_CH_VERSION,
  FIRMWARE,
  firmwarePath,
} from "./artifacts.ts";

Deno.test("install: os-release parsing and Debian-family detection", () => {
  const deb = parseOsRelease(
    'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\nVERSION_ID="13"\n',
  );
  assertEquals(deb.ID, "debian");
  assert(isDebianFamily(deb));
  assert(isDebianFamily(parseOsRelease("ID=ubuntu\nID_LIKE=debian\n")));
  assert(!isDebianFamily(parseOsRelease("ID=arch\n")));
});

Deno.test("install: tools map to deduplicated packages", () => {
  assertEquals(packagesFor(["qemu-img", "fuser", "stat", "df"]), [
    "coreutils",
    "psmisc",
    "qemu-utils",
  ]);
  assertThrows(() => packagesFor(["frobnicate"]), Error, "no known package");
});

Deno.test("artifacts: every pinned release covers both arches with sha256s", () => {
  assert(CLOUD_HYPERVISOR[DEFAULT_CH_VERSION]);
  for (const rel of Object.values(CLOUD_HYPERVISOR)) {
    for (const arch of ["x86_64", "aarch64"] as const) {
      for (const a of [rel[arch].vmm, rel[arch].remote]) {
        assert(/^https:\/\/github\.com\/cloud-hypervisor\//.test(a.url), a.url);
        assert(/^[a-f0-9]{64}$/.test(a.sha256), a.url);
      }
    }
  }
  assert(
    /^[a-f0-9]{64}$/.test(FIRMWARE.x86_64.sha256) &&
      /^[a-f0-9]{64}$/.test(FIRMWARE.aarch64.sha256),
  );
});

Deno.test("artifacts: nox installs under its own prefix, never /usr/local", () => {
  assertEquals(
    chPaths("v52.0").vmm,
    "/opt/vm/cloud-hypervisor/v52.0/cloud-hypervisor",
  );
  assert(firmwarePath("aarch64").endsWith("/CLOUDHV_EFI.fd"));
  assert(firmwarePath("x86_64").endsWith("/CLOUDHV.fd"));
  assert(!firmwarePath("x86_64").startsWith("/usr/local"));
});

Deno.test("console agent unit is hardened and points at the CA only when there is one", async () => {
  const { renderAgentUnit } = await import("./consoleagent.ts");
  const u = renderAgentUnit(true);
  for (
    const line of [
      "ProtectSystem=strict",
      "NoNewPrivileges=yes",
      "CapabilityBoundingSet=",
      "StateDirectory=nox-console-agent",
      "Restart=always",
    ]
  ) {
    if (!u.includes(line)) throw new Error(`missing ${line}`);
  }
  if (!u.includes("DENO_CERT=/etc/nox-console-agent/ca.crt")) {
    throw new Error("no CA env");
  }
  if (renderAgentUnit(false).includes("DENO_CERT")) {
    throw new Error("CA env without a CA");
  }
});

const UI = "https://nox.example.com";
const AGENT_BIN = "/usr/local/bin/nox-console-agent";
/** Each binary's path on a nox UI, and what its file is called on the host. */
const DOWNLOADS: Record<string, string> = {
  "": "nox-console-agent",
  "guest/": "nox-agent",
  "migrate/": "nox-migrate",
  "host/": "nox-host",
  "gateway/": "nox-gateway",
};

/** installAgent against a nox UI that serves only `kinds`, on a host whose files are in a temporary directory. */
async function installFrom(kinds: string[]) {
  const { installAgent } = await import("./consoleagent.ts");
  const files = await hostFiles();
  const tmps: string[] = [];
  const runner: Runner = {
    async run(cmd, args, opts): Promise<CommandResult> {
      if (cmd === "curl") {
        const tmp = args[args.indexOf("-o") + 1];
        tmps.push(tmp);
        const kind = args.at(-1)!.slice(`${UI}/api/v1/agent/download/`.length)
          .replace(hostArch(), "");
        if (!kinds.includes(kind)) {
          assert(opts?.allowFailure);
          return { code: 22, stdout: "", stderr: "curl: (22) error: 404\n" };
        }
        await Deno.writeTextFile(tmp, `new ${DOWNLOADS[kind]}`);
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return {
    files,
    tmps,
    install: () =>
      installAgent(runner, {
        url: UI,
        worker: "hv-1",
        enrollToken: "t",
        caCert: "",
        allow: [],
      }),
  };
}

Deno.test("installAgent: every binary is put in place from a temporary file of its own", async () => {
  const t = await installFrom(Object.keys(DOWNLOADS));
  try {
    const first = await t.install();
    assertEquals(first.filter((l) => l.includes("not available")), []);
    await t.install();
    assertEquals(t.tmps.length, 10);
    assertEquals(new Set(t.tmps).size, 10, "no path is used twice");
    for (const tmp of t.tmps) {
      const m = tmp.match(/^(.+)\.download-[0-9a-f-]{36}$/);
      assert(m, tmp);
      const dest = m[1];
      const name = dest.slice(dest.lastIndexOf("/") + 1);
      assertEquals(await Deno.readTextFile(dest), `new ${name}`);
      assertEquals((await Deno.stat(dest)).mode! & 0o777, 0o755);
      assert(first.includes(`${dest} (${hostArch()})`), first.join("\n"));
    }
    assertEquals(t.files.list().filter((f) => f.includes(".download")), []);
  } finally {
    await t.files.restore();
  }
});

Deno.test("installAgent: binaries the nox UI doesn't serve are reported and the install goes on", async () => {
  const t = await installFrom([""]);
  try {
    const changed = await t.install();
    for (const name of ["nox-agent", "nox-migrate", "nox-host"]) {
      assert(
        changed.includes(
          `${name} not available from ${UI} (curl: (22) error: 404)`,
        ),
        changed.join("\n"),
      );
    }
    assertEquals(await Deno.readTextFile(AGENT_BIN), "new nox-console-agent");
    assert(changed.includes("/etc/systemd/system/nox-console-agent.service"));
    assertEquals(t.files.list().filter((f) => f.includes(".download")), []);
  } finally {
    await t.files.restore();
  }
});

Deno.test("installAgent: without nox-console-agent the install fails, says what and where from, and keeps the old one", async () => {
  const t = await installFrom(Object.keys(DOWNLOADS).filter((k) => k !== ""));
  try {
    await Deno.writeTextFile(AGENT_BIN, "old");
    await assertRejects(
      t.install,
      Error,
      `nox-console-agent not available from ${UI}/api/v1/agent/download/${hostArch()}: curl: (22) error: 404`,
    );
    assertEquals(await Deno.readTextFile(AGENT_BIN), "old");
    assertEquals(t.tmps.length, 1);
    assertEquals(t.files.list(), [AGENT_BIN]);
  } finally {
    await t.files.restore();
  }
});
