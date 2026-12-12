import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  HELPER_RELEASES,
  LATEST_HELPER_VERSION,
  latestReleaseWith,
  releaseFile,
} from "./release.ts";
import {
  gatewayBin,
  gatewayDownload,
  OLD_GATEWAY_BINARY,
} from "./components.ts";
import { hostRoots } from "./paths.ts";

Deno.test("release: nox-gateway is pinned in the newest release, for both architectures", () => {
  assertEquals(latestReleaseWith("nox-gateway"), LATEST_HELPER_VERSION);
  assertEquals(latestReleaseWith("nox-host"), LATEST_HELPER_VERSION);
  for (const arch of ["x86_64", "aarch64"] as const) {
    assertEquals(
      HELPER_RELEASES[LATEST_HELPER_VERSION].sha256[
        releaseFile("nox-gateway", arch)
      ].length,
      64,
    );
  }
});

Deno.test("release: vm's helpers are the same bytes in every release of one nox commit", () => {
  const byCommit = new Map<string, Record<string, string>>();
  for (const r of Object.values(HELPER_RELEASES)) {
    const seen = byCommit.get(`${r.noxCommit} ${r.go}`);
    if (seen) {
      for (const [file, sha] of Object.entries(seen)) {
        if (r.sha256[file]) assertEquals(r.sha256[file], sha, file);
      }
    }
    byCommit.set(`${r.noxCommit} ${r.go}`, { ...seen, ...r.sha256 });
  }
});

Deno.test("gatewayDownload: the public release by default, with its pin", () => {
  const d = gatewayDownload({}, "x86_64");
  assertEquals(d.version, LATEST_HELPER_VERSION);
  assertEquals(
    d.url,
    `https://git.nytra.io/ehazlett/swamp-extensions/releases/download/vm-helpers-${LATEST_HELPER_VERSION}/nox-gateway-linux-x86_64`,
  );
  assertEquals(
    d.sha256,
    HELPER_RELEASES[LATEST_HELPER_VERSION].sha256[
      "nox-gateway-linux-x86_64"
    ],
  );
  assertEquals(
    gatewayDownload({ source: "default" }, "aarch64").url.endsWith(
      "/nox-gateway-linux-aarch64",
    ),
    true,
  );
});

Deno.test("gatewayDownload: a nox UI mirror serves it as kind gateway", () => {
  const d = gatewayDownload(
    { source: "nox:https://nox.example:7444/" },
    "aarch64",
  );
  assertEquals(
    d.url,
    "https://nox.example:7444/api/v1/agent/download/gateway/aarch64",
  );
});

Deno.test("gatewayDownload: refuses what it can't verify, takes a build of one's own with its sha256", () => {
  // 2026.12.12.1 predates nox-gateway in the release.
  assertThrows(
    () => gatewayDownload({ version: "2026.12.12.1" }, "x86_64"),
    Error,
    "no checksum for nox-gateway-linux-x86_64",
  );
  assertThrows(
    () => gatewayDownload({ version: "mine-1" }, "x86_64"),
    Error,
    "pass its sha256",
  );
  assertThrows(
    () => gatewayDownload({ version: "mine-1", sha256: "nope" }, "x86_64"),
  );
  const sha = "a".repeat(64);
  const d = gatewayDownload({
    source: "https://mirror.example/{version}/{helper}.{arch}",
    version: "mine-1",
    sha256: sha,
  }, "x86_64");
  assertEquals(d.url, "https://mirror.example/mine-1/nox-gateway.x86_64");
  assertEquals(d.sha256, sha);
  assertThrows(
    () =>
      gatewayDownload({ source: "https://mirror.example/one-file" }, "x86_64"),
    Error,
    "{helper} or {kind}",
  );
});

Deno.test("gatewayBin: where nox-bootstrap put it when it's there, else under vm's root", () => {
  const orig = hostRoots.exists;
  try {
    const have = new Set<string>();
    hostRoots.exists = (p) => have.has(p);
    assertEquals(gatewayBin(), "/opt/vm/nox-gateway/nox-gateway"); // clean host
    have.add("/opt/nox");
    assertEquals(gatewayBin(), "/opt/nox/nox-gateway/nox-gateway"); // not moved yet
    have.add("/opt/vm");
    assertEquals(gatewayBin(), "/opt/vm/nox-gateway/nox-gateway"); // moved, no copy yet
    have.add(OLD_GATEWAY_BINARY);
    assertEquals(gatewayBin(), OLD_GATEWAY_BINARY); // a copy at the old path (its unit names it) stays
  } finally {
    hostRoots.exists = orig;
  }
});
