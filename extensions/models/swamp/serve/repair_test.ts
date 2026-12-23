import assert from "node:assert/strict";
import { certificateDates, certificateEnd } from "./serve.ts";

async function certificate(days: number) {
  const dir = await Deno.makeTempDir();
  try {
    const { success } = await new Deno.Command("openssl", {
      args: [
        ..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes"
          .split(" "),
        ...["-subj", "/CN=example.com", "-days", String(days)],
        ...["-keyout", dir + "/key", "-out", dir + "/cert"],
      ],
      stdout: "null",
      stderr: "null",
    }).output();
    assert(success);
    return await Deno.readTextFile(dir + "/cert");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("serve: a certificate's end is its date and nothing else", async () => {
  const [short, long] = await Promise.all([certificate(3), certificate(300)]);
  const days = (end: string | null) =>
    Math.round((Date.parse(end!) - Date.now()) / 86400000);
  assert.equal(days(certificateEnd(short)), 3);
  // A chain is as good as the first of it to end.
  assert.equal(days(certificateEnd(long + short)), 3);
  assert.equal(certificateEnd("no certificate"), null);
  assert.equal(
    certificateEnd(
      "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
    ),
    null,
  );

  const asked: string[] = [];
  const dates = await certificateDates((name) => {
    asked.push(name);
    return name === "ca"
      ? Promise.reject(new Error("not in the vault"))
      : Promise.resolve(new TextEncoder().encode(short));
  });
  assert.deepEqual([days(dates.cert), dates.ca], [3, null]);
  // Only the public ones are read: never the key.
  assert.deepEqual(asked, ["cert", "ca"]);
});
