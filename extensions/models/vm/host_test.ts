import { assertEquals } from "jsr:@std/assert@1.0.19";
import { helperComponent } from "./host.ts";
import { readHostConfig } from "./_lib/hostconfig.ts";

Deno.test("host checks distinguish pinned, mismatched and missing helper binaries", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const paths = {
      "nox-host": dir + "/host",
      "nox-agent": dir + "/agent",
      "nox-migrate": dir + "/migrate",
    };
    await Deno.writeTextFile(paths["nox-host"], "abc");
    await Deno.writeTextFile(paths["nox-agent"], "changed");
    const sha =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const settings = {
      ...await readHostConfig(dir),
      helperChecksums: {
        "nox-host-linux-x86_64": sha,
        "nox-agent-linux-x86_64": sha,
        "nox-migrate-linux-x86_64": sha,
      },
    };
    const result = await helperComponent(settings, "x86_64", false, paths);
    assertEquals(result.files, {
      "nox-host": "pinned",
      "nox-agent": "other",
      "nox-migrate": "missing",
    });
    assertEquals(result.updateAvailable, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
