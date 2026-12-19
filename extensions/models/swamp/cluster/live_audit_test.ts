import assert from "node:assert/strict";
import { liveAudit, type Spec } from "./live_audit.ts";
import { generateTlsKey } from "./audit.ts";

async function sha256(text: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const random = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
    .replaceAll("+", "-").replaceAll("/", "_");

/** A fake swamp that serves one vault from a JSON file, as the CLI would. */
async function bed() {
  const dir = await Deno.makeTempDir({ prefix: "live-audit-test-" });
  const vault: Record<string, string> = {
    "nox-token": "nox_" + random(),
    "member-club": random(),
    "demo-lab-key": await generateTlsKey(),
  };
  const usedJoin = "sj_" + random();
  const jump = await generateTlsKey();
  await Deno.writeTextFile(dir + "/vault.json", JSON.stringify(vault));
  await Deno.writeTextFile(dir + "/jump", jump);
  await Deno.writeTextFile(
    dir + "/swamp.ts",
    `const v = JSON.parse(await Deno.readTextFile(${
      JSON.stringify(dir + "/vault.json")
    }));
const a = Deno.args;
if (a[1] === "list") console.log(JSON.stringify({ results: [{ name: "aster" }] }));
else if (a[1] === "list-keys") console.log(JSON.stringify({ secretKeys: Object.keys(v) }));
else if (a[1] === "read-secret") console.log(JSON.stringify({ value: v[a[3]] }));
else Deno.exit(2);
`,
  );
  const data = dir + "/data";
  await Deno.mkdir(data + "/deep", { recursive: true });
  await Deno.writeTextFile(data + "/clean.json", '{"ok":true}');
  const spec: Spec = {
    swamp: [Deno.execPath(), "run", "--allow-read", dir + "/swamp.ts"],
    repoDir: dir,
    files: [{ name: "jump", path: dir + "/jump" }],
    joinDigests: [await sha256(usedJoin)],
    roots: [data],
    skip: ["/delivered$"],
    selfTest: true,
  };
  return { dir, data, spec, vault, usedJoin, jump };
}

Deno.test("a clean tree passes, and the self test finds every planted form", async () => {
  const b = await bed();
  try {
    await Deno.writeTextFile(b.data + "/delivered", b.vault["member-club"]);
    const r = await liveAudit(b.spec);
    assert.deepEqual(r.hits, []);
    assert.deepEqual(r.wholeKeys, []);
    assert.equal(r.files, 1);
    assert.equal(r.secrets.length, 4);
    assert.ok(r.planted && r.planted.tried === r.planted.found);
    assert.ok(r.planted.tried >= 16);
    const out = JSON.stringify(r);
    for (const v of [...Object.values(b.vault), b.usedJoin, b.jump]) {
      assert.ok(!out.includes(v.trim()), "the report holds a value");
    }
  } finally {
    await Deno.remove(b.dir, { recursive: true });
  }
});

Deno.test("each secret is found, a used join token by its digest", async () => {
  const b = await bed();
  try {
    const cases: [string, string][] = [
      ["vault aster/nox-token", "x " + b.vault["nox-token"] + " y"],
      ["vault aster/member-club", btoa("ab" + b.vault["member-club"])],
      ["join token", JSON.stringify({ token: b.usedJoin })],
      ["file jump", JSON.stringify({ key: b.jump })],
    ];
    for (const [secret, text] of cases) {
      await Deno.writeTextFile(b.data + "/deep/leak", text);
      const r = await liveAudit({ ...b.spec, selfTest: false });
      assert.equal(r.hits.length, 1, secret);
      assert.equal(r.hits[0].secret, secret);
      assert.equal(r.hits[0].path, b.data + "/deep/leak");
      assert.ok(!JSON.stringify(r).includes(b.usedJoin));
    }
  } finally {
    await Deno.remove(b.dir, { recursive: true });
  }
});

Deno.test("a private key nobody listed is reported", async () => {
  const b = await bed();
  try {
    await Deno.writeTextFile(b.data + "/k.pem", await generateTlsKey());
    const r = await liveAudit({ ...b.spec, selfTest: false });
    assert.deepEqual(r.hits, []);
    assert.deepEqual(r.wholeKeys, [b.data + "/k.pem"]);
  } finally {
    await Deno.remove(b.dir, { recursive: true });
  }
});
