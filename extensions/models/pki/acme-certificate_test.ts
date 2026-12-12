import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import {
  behavior as acmeType,
  legoArgs,
  writeTree,
} from "./acme-certificate.ts";
import { createCA, issue } from "./_lib/pki.ts";
import type { CommandResult, Runner, RunOptions } from "../_lib/host/exec.ts";
import { fakeCtx, run } from "./fake_testing.ts";

/** A `lego` that leaves a certificate signed by `ca` in --path; `openssl` names the issuer. */
function fakeLego(
  ca: { certificate: string; key: string },
  calls: string[][],
  fail = "",
): Runner {
  return {
    async run(cmd: string, args: string[], _o?: RunOptions) {
      calls.push([cmd, ...args]);
      const ok = (stdout = ""): CommandResult => ({
        code: 0,
        stdout,
        stderr: "",
      });
      if (cmd === "openssl") return ok("issuer=CN = test CA\n");
      if (fail) return { code: 1, stdout: "", stderr: fail };
      const path = args[args.indexOf("--path") + 1];
      const name = args[args.indexOf("--cert.name") + 1];
      const names = args.flatMap((a, i) => args[i - 1] === "-d" ? [a] : []);
      const crt = `${path}/certificates/${name}.crt`;
      const have = await Deno.readTextFile(crt).catch(() => null);
      if (!have || args.includes("--renew-force")) {
        const { chain, key } = await issue(ca, names, 90);
        await writeTree(path, {
          [`certificates/${name}.crt`]: chain,
          [`certificates/${name}.key`]: key,
          "accounts/acct.json": "{}",
        });
      }
      return ok();
    },
  };
}

const acmeArgs = {
  names: ["app.example.test"],
  email: "ops@example.test",
  server: "https://acme.example.test/dir",
  http01: "serve.example.test:8402",
};

Deno.test("acme: run keeps lego's state in swamp and writes only when the certificate changed", async () => {
  const ca = await createCA("test CA", 365);
  const calls: string[][] = [];
  const f = fakeCtx("host-app", fakeLego(ca, calls));
  await run(acmeType, "run", acmeArgs, f.ctx);
  const first = f.data.get("certificate")!;
  assertEquals(first.dnsNames, ["app.example.test"]);
  assertEquals(first.issuer, "test CA");
  const files = JSON.parse(String(first.legoFiles));
  assert("certificates/host-app.crt" in files);
  assert("accounts/acct.json" in files);

  // The next run gets the saved state back, so lego finds the certificate current.
  assertEquals((await run(acmeType, "run", acmeArgs, f.ctx)).dataHandles, []);
  assertEquals(f.writes(), 1);

  await run(acmeType, "run", { ...acmeArgs, force: true }, f.ctx);
  assertEquals(f.writes(), 2);
  assertNotEquals(f.data.get("certificate")!.serial, first.serial);

  assert(f.world.vault.size > 0);
  await run(acmeType, "delete", {}, f.ctx);
  assertEquals(f.data.get("certificate"), undefined);
  assertEquals(
    [...f.world.vault.keys()],
    [],
    "the key and lego's files stay in the vault",
  );
});

Deno.test("acme: a failed lego run reports its last lines and writes nothing", async () => {
  const ca = await createCA("test CA", 365);
  const f = fakeCtx("host-app", fakeLego(ca, [], "acme: rate limited\n"));
  await assertRejects(
    () => run(acmeType, "run", acmeArgs, f.ctx),
    Error,
    "lego: acme: rate limited",
  );
  assertEquals(f.writes(), 0);
});

Deno.test("acme: lego's argv answers HTTP-01 on the given port and forces renewal only when asked", () => {
  const a = RunArgs({ ...acmeArgs, names: ["a.test", "b.test"] });
  const args = legoArgs("/tmp/x", a, "host-a");
  assertEquals(args.slice(0, 3), ["run", "--path", "/tmp/x"]);
  assertEquals(args.filter((_, i) => args[i - 1] === "-d"), [
    "a.test",
    "b.test",
  ]);
  assertEquals(args[args.indexOf("--http.address") + 1], ":8402");
  assertEquals(args[args.indexOf("--cert.name") + 1], "host-a");
  assert(!args.includes("--renew-force"));
  assert(
    legoArgs("/tmp/x", RunArgs({ ...acmeArgs, force: true }), "h").includes(
      "--renew-force",
    ),
  );
});

Deno.test("acme: saved lego files can't escape the run's directory", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(() => writeTree(dir, { "../x": "" }), Error, "../x");
    await assertRejects(() => writeTree(dir, { "/etc/x": "" }), Error);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

function RunArgs(a: unknown) {
  return acmeType.methods.run.arguments.parse(a);
}
