// A cluster's public address, from the journal's side: a cluster that is
// enrolled (testdata), a provider and a member that only answer. The member's
// own part is in ../serve/publish_test.ts, the provider's in its package.
import assert from "node:assert/strict";
import { settings } from "../serve/state.ts";
import type { Runtime } from "../serve/runtime.ts";
import type { SignIn } from "../serve/publish.ts";
import { attempt, runtime } from "./controller.ts";
import type { Context } from "./provider.ts";
import {
  dropAddress,
  type Outside,
  publicApprove,
  publicClose,
  publicFinish,
  publicOpen,
  publicServe,
} from "./public.ts";
import { current } from "./setup.ts";
import { load, save } from "./state.ts";

const old = JSON.parse(
  await Deno.readTextFile(
    new URL("testdata/state_before_upgrades.json", import.meta.url),
  ),
);
const APPROVE = {
  state: "waiting" as const,
  url: "https://club.example.com/device?user_code=ABCD-1234",
  code: "ABCD-1234",
};
const people = { admins: ["alice"], collectives: ["example-team"] };

interface Rig {
  root: string;
  context: Context;
  out: Outside;
  /** What the provider and the member were asked, in order. */
  calls: string[];
  /** What the steps told whoever follows the run. */
  said: string[];
  /** What they answer next. The last one stays. */
  says: {
    address: Record<string, unknown>[];
    publish: SignIn[];
    wait: SignIn[];
    ready: number | null;
    api: number | null;
    features: string[];
    scopes: string[] | null | undefined;
  };
  run: (who?: typeof people) => Promise<string[]>;
}
async function rig(use: (r: Rig) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const root = dir + "/controller";
  try {
    await Deno.mkdir(root + "/serve", { recursive: true });
    for (const d of [root, root + "/serve"]) await Deno.chmod(d, 0o700);
    for (const [name, text] of Object.entries(old.files)) {
      await Deno.writeTextFile(root + "/" + name, text as string, {
        mode: 0o600,
      });
    }
    const calls: string[] = [];
    const said: string[] = [];
    const up = {
      state: "running",
      hostname: "bright-river.apps.example.com",
      source: "192.0.2.9",
    };
    const says: Rig["says"] = {
      address: [{ state: "pending" }, up],
      publish: [APPROVE],
      wait: [APPROVE, { state: "ready" }],
      ready: 200,
      api: 401,
      features: ["public-address"],
      scopes: ["serve:*", "oauth:manage"],
    };
    const next = <T>(list: T[]) => list.length > 1 ? list.shift()! : list[0];
    let last: Record<string, unknown> = {};
    const context: Context = {
      logger: { info: (what) => void said.push(what) },
      vaultService: { get: () => Promise.resolve("the-key\n") },
      runModel: ({ definition, method, arguments: args }) => {
        assert.equal(definition, "lab-vms");
        calls.push(method);
        const { cluster } = args as { cluster?: unknown };
        if (method === "capabilities") {
          last = {
            images: ["debian-13"],
            sizeClasses: [],
            limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
            networks: ["lab"],
            features: says.features,
          };
        } else if (method === "ensurePublicAddress") {
          last = { cluster, ...next(says.address) };
        } else if (method === "deletePublicAddress") {
          last = { cluster, state: "absent" };
        } else return Promise.resolve({ ok: false, error: { message: "no" } });
        return Promise.resolve({ ok: true, resources: [{ name: "it" }] });
      },
      readModelData: () => Promise.resolve([{ name: "it", attributes: last }]),
    };
    const told = (what: string, r: Runtime) => {
      const { public: p, publicBefore } = settings.parse(r.config);
      calls.push(
        what + " " + (p ? p.admins.join("+") : "nobody") +
          (publicBefore
            ? " was " + publicBefore.map((b) => b.admins.join("+")).join(",")
            : ""),
      );
    };
    const out: Outside = {
      publish: (
        _,
        r,
      ) => (told("publish", r), Promise.resolve(next(says.publish))),
      await: () => (calls.push("await"), Promise.resolve(next(says.wait))),
      unpublish: (_, r) => (told("unpublish", r), Promise.resolve()),
      scopes: (key) => {
        assert.equal(key, "the-key");
        return Promise.resolve(says.scopes);
      },
      status: (url) => {
        assert(url.startsWith("https://bright-river.apps.example.com/"));
        return Promise.resolve(url.endsWith("/ready") ? says.ready : says.api);
      },
      sleep: () => Promise.resolve(),
    };
    // The workflow's steps, with its guards.
    const run = async (who = people) => {
      const id = crypto.randomUUID();
      const seen: string[] = [];
      const note = (
        r: { phase: string; status: string },
      ) => (seen.push(r.phase + ":" + r.status), r.status);
      const first = note(
        await publicOpen(root, { run: id, ...who }, context, out),
      );
      if (first === "refused") return seen;
      if (first === "progress") {
        const second = note(await publicServe(root, { run: id }, context, out));
        if (["waiting", "progress"].includes(second)) {
          note(await publicApprove(root, { run: id }, context, out));
        }
      }
      const end = await publicFinish(root, { run: id }, context, out);
      note(end);
      if (end.reason) seen.push(end.reason);
      return seen;
    };
    await use({ root, context, out, calls, said, says, run });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
/** The settings any other operation gives the member. */
async function given(r: Rig) {
  const s = await load(r.root);
  const c = await current(r.root, s.scope);
  const { config } = await runtime(
    c,
    s,
    attempt(s, crypto.randomUUID(), "validate"),
    r.context,
    () => true,
  );
  return config;
}

Deno.test("public: the address, one approval, and it is open and stays so", () =>
  rig(async (r) => {
    const before = await given(r);
    assert.equal(before.public, undefined);
    assert.deepEqual(await r.run(), [
      "address:progress",
      "serve:waiting",
      "sign-in:progress",
      "finish:open",
    ]);
    assert.deepEqual(r.calls, [
      "capabilities",
      "ensurePublicAddress",
      "ensurePublicAddress",
      "publish alice",
      "await",
      "await",
      "await",
    ]);
    assert.deepEqual(r.said, [
      "Checking the shared Swamp Club key",
      "Provisioning an address in the provider",
      "Putting the serve behind {hostname}",
      "Waiting for your approval at Swamp Club",
      "Waiting for {hostname} to answer",
    ]);
    // Every other operation keeps the serve behind it.
    const after = await given(r);
    assert.deepEqual(after, {
      ...before,
      public: {
        hostname: "bright-river.apps.example.com",
        source: "192.0.2.9",
        ...people,
      },
    });
  }));

Deno.test("public: the record has the link and the code while it waits", () =>
  rig(async (r) => {
    const run = crypto.randomUUID();
    await publicOpen(r.root, { run, ...people }, r.context, r.out);
    const record = await publicServe(r.root, { run }, r.context, r.out);
    assert.deepEqual(record.signIn, { url: APPROVE.url, code: APPROVE.code });
    assert.equal(record.hostname, "bright-river.apps.example.com");
    assert.deepEqual(record.admins, ["alice"]);
    // Nothing else touches a serve that waits, and no other run goes on.
    await assert.rejects(() => given(r), /half done/);
    const other = { run: crypto.randomUUID() };
    const refused = await publicFinish(r.root, other, r.context, r.out);
    assert.equal(refused.status, "refused");
    assert.equal((await load(r.root)).public!.phase, "sign-in");
  }));

Deno.test("public: nobody approves, and the cluster is what it was", () =>
  rig(async (r) => {
    const before = await Deno.readTextFile(r.root + "/controller.json");
    r.says.wait = [APPROVE];
    const seen = await r.run();
    assert.deepEqual(seen.slice(2), [
      "sign-in:stopped",
      "finish:closed",
      "nobody approved the sign-in in time",
    ]);
    assert.deepEqual(r.calls.slice(-2), [
      "unpublish nobody was alice",
      "deletePublicAddress",
    ]);
    const after = await Deno.readTextFile(r.root + "/controller.json");
    assert.equal(after, before);
  }));

Deno.test("public: a key the serve would stop on is refused before anything is touched", () =>
  rig(async (r) => {
    const how = ": make a new one with swamp auth token create";
    for (
      const [scopes, why] of [
        [["serve:*"], "the shared Swamp Club key lacks oauth:manage"],
        [["*"], "the shared Swamp Club key lacks oauth:manage"],
        [[], "the shared Swamp Club key lacks serve:* and oauth:manage"],
        [null, "Swamp Club refuses the shared key"],
      ] as const
    ) {
      r.says.scopes = scopes && [...scopes];
      const o = await publicOpen(
        r.root,
        { run: crypto.randomUUID(), ...people },
        r.context,
        r.out,
      );
      assert.deepEqual([o.status, o.reason], ["refused", why + how]);
    }
    assert(r.calls.every((c) => c === "capabilities"));
    // No answer from Swamp Club stops nothing.
    r.says.scopes = undefined;
    assert.equal((await r.run()).at(-1), "finish:open");
    // It has its client now: another key does not matter to it.
    r.says.scopes = ["serve:*"];
    assert.equal((await r.run()).at(-1), "finish:open");
  }));

Deno.test("public: a serve that does not start says why, and the address goes", () =>
  rig(async (r) => {
    r.says.publish = [{ state: "stopped", why: "key-scope" }];
    assert.deepEqual((await r.run()).slice(1), [
      "serve:stopped",
      "finish:closed",
      "the serve stopped at its start: its Swamp Club key lacks a scope, make a new one with swamp auth token create",
    ]);
    assert.equal(r.calls.at(-1), "deletePublicAddress");
  }));

Deno.test("public: a load balancer that takes its time keeps its address", () =>
  rig(async (r) => {
    const up = r.says.address.at(-1)!;
    // About ten minutes of not serving, and then as long without an answer.
    r.says.address = [...Array(120).fill({ state: "pending" }), up];
    let looks = 0;
    const status = r.out.status;
    r.out.status = (url) => ++looks > 100 ? status(url) : Promise.resolve(null);
    assert.equal((await r.run()).at(-1), "finish:open");
    assert(!r.calls.includes("deletePublicAddress"));
  }));

Deno.test("public: an address that answers wrong, or asks nobody to sign in, is taken back", async () => {
  await rig(async (r) => {
    r.says.ready = 503;
    assert.match((await r.run()).at(-1)!, /does not answer \(503\)/);
    assert.equal((await load(r.root)).public, undefined);
  });
  await rig(async (r) => {
    r.says.api = 200;
    assert.match((await r.run()).at(-1)!, /does not ask for a sign-in/);
    assert.equal((await load(r.root)).public, undefined);
  });
});

Deno.test("public: other people get in, or the ones before them still do", () =>
  rig(async (r) => {
    await r.run();
    r.calls.length = 0;
    r.says.wait = [APPROVE];
    r.says.publish = [APPROVE, { state: "ready" }];
    const bob = { admins: ["bob"], collectives: [] };
    const seen = await r.run(bob);
    assert.equal(seen.at(-2), "finish:kept");
    // The address itself stays.
    assert(!r.calls.includes("deletePublicAddress"));
    assert.deepEqual(r.calls.filter((c) => c.startsWith("publish")), [
      "publish bob was alice",
      "publish alice was alice,bob",
    ]);
    assert.deepEqual((await given(r)).public?.admins, ["alice"]);
    r.says.wait = [{ state: "ready" }];
    assert.equal((await r.run(bob)).at(-1), "finish:open");
    const now = await given(r);
    assert.deepEqual(now.public?.admins, ["bob"]);
    assert.equal(now.publicBefore, undefined);
  }));

Deno.test("public: a run that was killed is gone on with by the next one", () =>
  rig(async (r) => {
    const run = crypto.randomUUID();
    await publicOpen(r.root, { run, ...people }, r.context, r.out);
    await publicServe(r.root, { run }, r.context, r.out);
    r.says.publish = [{ state: "ready" }];
    r.says.wait = [{ state: "ready" }];
    const seen = await r.run({ admins: ["bob"], collectives: [] });
    assert.equal(seen.at(-1), "finish:open");
    // The serve may still have had the first run's people.
    assert(r.calls.includes("publish bob was alice"));
  }));

Deno.test("public: refused before anything is made, where it cannot be", () =>
  rig(async (r) => {
    r.says.features = [];
    assert.deepEqual(await r.run(), ["address:refused"]);
    assert.deepEqual(r.calls, ["capabilities"]);
    r.says.features = ["public-address"];
    const s = await load(r.root);
    await save(r.root, { ...s, initialization: "creating" });
    assert.deepEqual(await r.run(), ["address:refused"]);
    await save(r.root, { ...s, destroyed: true });
    assert.deepEqual(await r.run(), ["address:refused"]);
    assert.equal((await load(r.root)).public, undefined);
  }));

Deno.test("public: the provider's own reason is what the end says", () =>
  rig(async (r) => {
    r.says.address = [{ state: "failed", diagnostic: "no domain" }];
    assert.deepEqual(await r.run(), [
      "address:stopped",
      "finish:closed",
      "address: no domain",
    ]);
  }));

Deno.test("public: closed, twice, and a destroy takes the address with it", () =>
  rig(async (r) => {
    await r.run();
    r.calls.length = 0;
    const run = crypto.randomUUID();
    for (let i = 0; i < 2; i++) {
      const end = await publicClose(r.root, { run }, r.context, r.out);
      assert.equal(end.status, "closed");
    }
    assert.deepEqual(r.calls, [
      "unpublish nobody was alice",
      "deletePublicAddress",
    ]);
    assert.equal((await given(r)).public, undefined);
    r.says.wait = [{ state: "ready" }];
    await r.run();
    r.calls.length = 0;
    const s = await load(r.root);
    await dropAddress(await current(r.root, s.scope), s, r.context);
    assert.deepEqual(r.calls, ["deletePublicAddress"]);
    assert.equal((await load(r.root)).public, undefined);
  }));
