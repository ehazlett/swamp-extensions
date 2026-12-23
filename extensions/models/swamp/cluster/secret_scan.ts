/**
 * Test helper: the secret audit of the sandboxed rows (check_acceptance.ts
 * and Aster's check_environment.ts), over the bench of fixture.ts.
 */
import assert from "node:assert/strict";
import { repoRoot, settled } from "../../provider/contract/ssh_harness.ts";
import type { AuditReport } from "./acceptance.ts";
import { Audit, walk, WHOLE_KEY } from "./audit.ts";
import type { Bench, Fixture } from "./fixture.ts";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const latin1 = new TextDecoder("latin1");

/**
 * The secret audit. It looks for every secret of the run (the join token,
 * the sign-in and club credentials, the TLS key, the member's access token,
 * every SSH private key and everything else the vault holds), raw and
 * encoded, in:
 *
 * - every file under the sandbox: the swamp data directory of the
 *   management repo and of every member repo (data, method outputs, run
 *   history, reports, logs, the stored plans, the vault's own store), the
 *   controller, provider and serve journals, the sshd's log and
 *   configuration, the fake API's log, the member doubles' state, HOME;
 * - everything every swamp process printed, to stdout and stderr;
 * - the committed fixtures: the provider and swamp packages of the checkout.
 *
 * The only files left out are the test's own list of secrets, the sshd's
 * private key files and the files a secret is delivered to on the member.
 * It also fails on any whole private key, whoever made it.
 *
 * `printed` is what the swamp processes print, as the caller gathers it.
 * `scan` takes the clusters of the row that runs now, for their worker
 * tokens; without `vault` it does not read the vault again.
 */
export async function secretScan(bench: Bench, printed: string[]) {
  const { base, repo, sshd } = bench;
  const audit = new Audit();
  for (const [name, value] of Object.entries(bench.secrets)) {
    audit.add(name, value);
  }
  audit.add("fleet key", bench.fleetKey.privateKey);
  audit.add("sshd host key", await Deno.readTextFile(sshd.dir + "/host_key"));

  /** The vault's secrets, read once each. They are never printed here. */
  const vaulted = new Set<string>();
  async function vaultSecrets() {
    const found = await new Deno.Command("swamp", {
      cwd: repo.dir,
      args: ["vault", "list", "--json"],
      stdin: "null",
    }).output();
    const vaults: string[] = JSON.parse(text(found.stdout)).results.map((
      v: { name: string },
    ) => v.name);
    assert(vaults.includes("default"), "the vaults could not be listed");
    for (const vault of vaults) {
      const listed = await new Deno.Command("swamp", {
        cwd: repo.dir,
        args: ["vault", "list-keys", vault, "--json"],
        stdin: "null",
      }).output();
      assert(listed.success, "the vault's keys could not be listed");
      const keys: unknown = JSON.parse(text(listed.stdout)).secretKeys;
      assert(Array.isArray(keys), "the vault's keys could not be listed");
      if (vault === "default") assert(keys.length >= 6, "the vault is empty");
      for (const entry of keys) {
        const key = String(entry);
        if (vaulted.has(vault + "/" + key)) continue;
        const read = await new Deno.Command("swamp", {
          cwd: repo.dir,
          args: ["vault", "read-secret", vault, key, "--force", "--json"],
          stdin: "null",
        }).output();
        assert(read.success, "a vault secret could not be read: " + key);
        const value = JSON.parse(text(read.stdout)).value;
        assert(typeof value === "string" && value.length > 0, key);
        audit.add("vault " + key, value);
        vaulted.add(vault + "/" + key);
      }
    }
  }

  /** Where a secret may be: the test's own list, key files, the member. */
  const kept = (path: string) =>
    path === bench.secretsFile ||
    /^(host_key|user_key_\d+|other_host_key)$/.test(
      path.startsWith(sshd.dir + "/") ? path.slice(sshd.dir.length + 1) : "",
    ) ||
    // A worker machine's host key, and the files a worker's tokens are
    // delivered to.
    /\/machine-[0-9.]+\/host_key$/.test(path) ||
    /\/workers\/secrets\/[a-z0-9-]+@[0-9.]+\/(token|server-token)$/.test(
      path,
    ) ||
    /\/members\/[^/]+\/root\/(club|signin|key|cert|ca|access|join)$/.test(path);
  const fixtures = ["extensions/models/provider", "extensions/models/swamp"]
    .map((dir) => repoRoot() + dir);

  async function scan(
    current: Fixture[],
    vault = true,
  ): Promise<AuditReport> {
    if (vault) await vaultSecrets();
    // The tokens the worker double delivered are secrets too.
    for (const [i, f] of current.entries()) {
      for (const [name, value] of Object.entries(await f.workerTokens())) {
        const as = "worker " + (i ? f.environment.cluster + " " : "") + name;
        if (!audit.names.includes(as)) audit.add(as, value);
      }
    }
    const all = printed.join("\n");
    audit.check(all, "what swamp printed");
    assert(!WHOLE_KEY.test(all), "a private key is in what swamp printed");
    let files = 0;
    let fixed = 0;
    await settled(async () => {
      files = fixed = 0;
      for (const root of [base, ...fixtures]) {
        for await (const path of walk(root)) {
          if (kept(path)) continue;
          const content = latin1.decode(await Deno.readFile(path));
          audit.check(content, path);
          // audit.ts and the harness name the armour line. No key follows it.
          assert(!WHOLE_KEY.test(content), "a private key is in " + path);
          if (root === base) files++;
          else fixed++;
        }
      }
    });
    return {
      files,
      fixtures: fixed,
      secrets: audit.names,
      printed: all.length,
    };
  }
  return { audit, scan };
}
