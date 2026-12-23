// The vault's certificate, held to its key, its CA, its names and the clock
// before a serve is stopped for it. The exchange itself, on a real member:
// check_member.ts; under an interruption: cluster/live_acceptance.ts.
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { certificates } from "./check_member.ts";
import {
  checkCertificate,
  ExchangeError,
  type SecretFile,
} from "./exchange.ts";

const DAY = 86400000;

Deno.test("a certificate is held to its key, its CA, its names and the clock", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await certificates(dir + "/a");
    await certificates(dir + "/b");
    const read = async (at: string) => ({
      club: "",
      signin: "",
      key: await Deno.readTextFile(dir + at + "/member.key"),
      cert: await Deno.readTextFile(dir + at + "/member.pem"),
      ca: await Deno.readTextFile(dir + at + "/ca.pem"),
    });
    const a = await read("/a"), b = await read("/b");
    const held = (
      files: Record<SecretFile, string>,
      listen?: string,
      now?: number,
    ) =>
      checkCertificate(
        (name) => Promise.resolve(new TextEncoder().encode(files[name])),
        listen,
        now,
      );
    const refused = async (code: string, ...args: Parameters<typeof held>) => {
      const error = await assertRejects(() => held(...args), ExchangeError);
      assertEquals(error.code, code);
    };

    const end = Date.parse(await held(a, "127.0.0.2"));
    assertEquals(Math.round((end - Date.now()) / DAY), 2);
    // With its CA sent along, and with both CAs trusted.
    await held({ ...a, cert: a.cert + a.ca, ca: b.ca + a.ca });
    await refused("certificate-key", { ...a, key: b.key });
    await refused("certificate-key", { ...a, key: "no key" });
    await refused("certificate-ca", { ...a, ca: b.ca });
    await refused("certificate-names", a, "192.0.2.10");
    await refused("certificate-expired", a, undefined, Date.now() + 3 * DAY);
    await refused(
      "certificate-not-yet-valid",
      a,
      undefined,
      Date.now() - DAY,
    );
    await refused("certificate-unreadable", { ...a, cert: "nothing" });
    await refused("certificate-unreadable", { ...a, ca: "" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
