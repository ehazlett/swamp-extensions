import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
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
    "/opt/nox/cloud-hypervisor/v52.0/cloud-hypervisor",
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
