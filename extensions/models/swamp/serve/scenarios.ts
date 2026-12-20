/**
 * The serve scenarios. `check_serve.ts` runs them in the harness sandbox,
 * where every command they cause reaches the sshd through `@swamp/ssh` (see
 * lab.ts and relay.ts). Each has one `Deno.test` in simulation_test.ts.
 */
import assert from "node:assert/strict";
import { fingerprint } from "../../provider/contract/contract.ts";
import {
  boundMember,
  initializeSimulation,
  release,
  targetGuard,
} from "./serve.ts";
import { bytes, check, digest, smokeWorkflow } from "./state.ts";
import { grants } from "./install.ts";
import {
  type Bench,
  hub,
  iso,
  type Lab,
  lab,
  now,
  unique,
  workflow,
  zero,
} from "./lab.ts";

const pin = release.version;
const equal: typeof assert.equal = assert.equal;
type Instance = { result: string };
const local = (l: Lab, result: string) =>
  l.edit((s) => {
    (s.link.instances as Instance[])[0].result = result;
  });

/** Run once and require a status. A failure shows the sanitized outcome. */
async function expect(l: Lab, status: string, note = "") {
  const out = await l.run();
  equal(
    out.status,
    status,
    [note, out.phase, out.reason, ...l.calls.slice(-4)].join(" "),
  );
  return out;
}
const differs = async (l: Lab, note: string) => {
  const out = await l.run();
  assert(out.status !== "ready", note);
  // The run got as far as the member: it was not refused for another reason.
  assert(out.phase !== "guard", note + " " + l.calls.slice(-3));
};

export type Scenario = (bench: Bench) => Promise<void>;

/** A first bootstrap has to fit in one execution: swamp allows 100 calls. */
export const FIRST_BOOTSTRAP_CALLS = 60;

export const scenarios: Record<string, Scenario> = {
  "first apply, repeat and guarded member capability": (b) =>
    lab(b, async (l) => {
      const before = await expect(l, "ready");
      equal(before.memberId, l.mid);
      equal(before.instanceId, l.instance);
      assert(before.simulated && before.synthetic);
      assert(
        l.sshCalls > 30 && l.sshCalls <= FIRST_BOOTSTRAP_CALLS,
        "a first bootstrap made " + l.sshCalls + " @swamp/ssh calls",
      );
      assert.deepEqual(await l.run(), before);
      for (
        const op of [
          "activate",
          "repo",
          "mint",
          "join",
          "start",
          "federation.token.create",
          "remove-join",
        ]
      ) equal(l.count(op), 1, op);
      assert(!await l.has("join"));
      // The secret files arrived whole through the seam, and are private.
      for (const name of ["club", "key", "cert", "ca"]) {
        equal(await l.read(name), l.secrets[name]);
        equal((await Deno.lstat(l.root + "/" + name)).mode! & 0o777, 0o600);
      }
      equal(
        await l.read("signin"),
        "SWAMP_SIGNIN_TOKEN=" + l.secrets.signin + "\n",
      );
      const m = boundMember(l.request, l.rig);
      await m.validate();
      await m.submit(unique());
      await m.history(unique());
      await m.measure();
      await assert.rejects(() => m.history("invalid"));
      l.claim = false;
      await assert.rejects(() => m.measure());
    }),

  "remote-only switched in place with a listener and a placed smoke": (b) =>
    lab(b, async (l) => {
      const before = await expect(l, "ready");
      const placed = bytes("workflow: " + smokeWorkflow + " placed");
      const hashed = await digest(placed);
      const base = l.rig.config;
      const config = {
        ...base,
        remoteOnly: true as const,
        listen: "10.0.48.2",
        smoke: { workflowHash: hashed, pool: "smoke" },
      };
      // Without a placement for the smoke, or a listener, it is refused
      // before anything is reached.
      for (
        const bad of [
          { ...config, smoke: { workflowHash: hashed } },
          { ...config, smoke: { pool: "smoke" } },
          { ...config, listen: undefined },
          { ...config, listen: "0.0.0.0" },
        ]
      ) {
        l.rig = { ...l.rig, config: bad };
        const out = await l.run();
        equal(out.phase, "guard", JSON.stringify(out));
      }
      l.rig = {
        ...l.rig,
        config,
        sources: { ...l.rig.sources, workflow: () => Promise.resolve(placed) },
      };
      // The Hub still has the fingerprint from before the restart: pending.
      const pending = await expect(l, "pending", "stale fingerprint");
      equal(pending.reason, "check-in-pending");
      // Stopped once for the admin token, the unit and smoke switched, and
      // started again: one restart.
      for (const op of ["stop", "admin", "reconfigure"]) equal(l.count(op), 1);
      equal(l.count("start"), 2);
      equal(l.count("install"), 3);
      assert(await l.has("admin"));
      // The TLS files went again with the change; the sign-in did not.
      for (const f of ["key", "cert", "ca"]) equal(l.count("put:" + f), 2, f);
      equal(l.count("put:club"), 1);
      const m = await l.member();
      equal(m.restarts, 1);
      assert.notEqual(m.instance, before.instanceId);
      const unitFile = await l.read("unit");
      assert(
        unitFile.includes("--host 0.0.0.0 --trusted-hosts 10.0.48.2") &&
          unitFile.includes(" --remote-only "),
      );
      // The restarted serve checks in, remote-only; the old instance was
      // last seen before it started.
      const stopped = l.record.live.instances[0];
      stopped.lastSeenAt = iso(now - 121000);
      l.record.fingerprint.remoteOnly = true;
      l.record.fingerprint.workers.total = 1;
      l.record.live.instances.push({
        instanceId: m.instance as typeof stopped.instanceId,
        lastSeenAt: iso(),
        runtime: { startedAt: m.started, ready: true },
      });
      const after = await expect(l, "ready");
      equal(after.memberId, before.memberId);
      equal(after.instanceId, m.instance);
      // Nothing was enrolled, started or restarted again.
      for (const op of ["federation.token.create", "join", "mint", "admin"]) {
        equal(l.count(op), 1, op);
      }
      equal(l.count("reconfigure"), 1);
      equal(l.count("start"), 2);
      assert.deepEqual(await l.run(), after);
      equal(l.count("reconfigure"), 1);
      equal((await l.member()).restarts, 1);
      // The smoke goes with its placement.
      await boundMember(l.request, l.rig).submit(unique());
      assert(
        l.logs.some((x) => x.includes('"--input","pool=smoke","--detach"')),
      );
      // A second serve of the member, seen after this one started: refused.
      stopped.lastSeenAt = iso(now - 1000);
      equal((await l.run()).status, "blocked");
      stopped.lastSeenAt = iso(now - 121000);
      // Back to local, in place: the old unit, one more restart.
      // The local smoke goes back in place of the placed one.
      l.rig = {
        ...l.rig,
        config: { ...base, smoke: { workflowHash: hashed } },
        sources: {
          ...l.rig.sources,
          workflow: () => Promise.resolve(workflow),
        },
      };
      l.record.fingerprint.remoteOnly = false;
      // The remote-only instance stops with the restart.
      l.record.live.instances[1].lastSeenAt = iso(now - 61000);
      const back = await expect(l, "pending", "new instance not seen yet");
      equal(back.reason, "check-in-pending");
      equal(l.count("reconfigure"), 2);
      equal(l.count("install"), 4);
      assert(!(await l.read("unit")).includes("remote-only"));
    }),

  "reopen after lost acknowledgement of each guest effect": async (b) => {
    for (
      const op of [
        "prepare",
        "put:release.0",
        "activate",
        "put:club",
        "repo",
        "install",
        "configure",
        "grant",
        "mint",
        "deliver",
        "put:join",
        "join",
        "start",
        "remove-join",
      ]
    ) {
      await lab(b, async (l) => {
        l.drop = op;
        await expect(l, "blocked", op);
        equal(l.calls.at(-1), op);
        const retry = await expect(l, "ready", op);
        equal(retry.memberId, l.mid);
        for (
          const once of [
            "repo",
            "activate",
            "mint",
            "join",
            "start",
            "remove-join",
            "federation.token.create",
          ]
        ) equal(l.count(once), 1, op);
      });
    }
  },

  "accepted exchange with lost reply reuses native join on restart": (b) =>
    lab(b, async (l) => {
      await l.edit((s) => {
        s.loseExchange = true;
      });
      await expect(l, "pending");
      const joining = await l.member();
      assert(joining.accepted && await l.has("join"));
      await l.edit((s) => {
        s.guest.running = false;
        s.loseExchange = false;
      });
      equal((await l.run()).memberId, l.mid);
      equal((await l.member()).nativeJoin, joining.nativeJoin);
      equal(l.count("join"), 1);
      equal(l.count("federation.token.create"), 1);
      equal(l.count("remove-join"), 1);
    }),

  "ADV-1-2 Hub visibility before local success preserves the token": (b) =>
    lab(b, async (l) => {
      await local(l, "waiting");
      await expect(l, "pending");
      assert((await l.member()).accepted && await l.has("join"));
      equal(l.count("remove-join"), 0);
      await local(l, "ok");
      await expect(l, "ready");
      equal(l.count("remove-join"), 1);
      equal(l.count("federation.token.create"), 1);
    }),

  // Was: a valid guest-agent receipt with the wrong owner. Over SSH the copy
  // or delivery succeeds, and the file's owner or mode on the member is wrong.
  "ADV-1-1 a remote file with the wrong owner or mode blocks use": async (
    b,
  ) => {
    for (const wrong of ["owner", "mode"]) {
      for (const file of ["club", "join", "access"]) {
        await lab(b, async (l) => {
          const made = file === "access" ? "deliver" : "put:" + file;
          if (wrong === "owner") {
            await l.edit((s) => {
              s.badOwner = file;
            });
          } else {
            l.after = async (op) => {
              if (op === made) await Deno.chmod(l.root + "/" + file, 0o640);
            };
          }
          await expect(l, "blocked", wrong + " " + file);
          equal(l.count(made), 1);
          equal(l.calls.at(-1), "stat");
          assert(await l.has(file), file);
          equal(l.count("start"), 0);
          equal(l.count("join"), 0);
        });
      }
    }
  },

  "pending before, during and after enrollment": (b) =>
    lab(b, async (l) => {
      l.down = true;
      equal((await l.run()).enrollment, "pending");
      equal(l.count("federation.member.get"), 3);
      equal(l.count("prepare"), 0);
      l.down = false;
      l.onCall = (op) => {
        if (op === "start") l.down = true;
      };
      const pending = await l.run();
      equal(pending.visibility, "pending");
      assert(await l.has("join"));
      l.down = false;
      await expect(l, "ready");
      l.down = true;
      const after = await expect(l, "pending");
      equal(after.visibility, "pending");
      equal(after.memberId, l.mid);
      l.down = false;
      await expect(l, "ready");
      equal(l.count("federation.token.create"), 1);
    }),

  "uncertain issuance without a file cannot remint": (b) =>
    lab(b, async (l) => {
      l.drop = "federation.token.create";
      await expect(l, "blocked");
      equal((await l.run()).status, "blocked");
      equal(l.count("federation.token.create"), 1);
      equal(l.count("start"), 0);
    }),

  "expired stage, refused link and collisions fail closed": async (b) => {
    await lab(b, async (l) => {
      l.drop = "join";
      await expect(l, "blocked");
      equal(l.count("join"), 1);
      l.rig.now = () => now + 601000;
      l.hubClock = now + 601000;
      const out = await expect(l, "blocked");
      equal(out.phase, "enrollment");
      equal(l.count("start"), 0);
      equal(l.count("federation.token.create"), 1);
    });
    await lab(b, async (l) => {
      await l.edit((s) => {
        s.accepted = true;
      });
      equal((await expect(l, "blocked")).phase, "enrollment");
      equal(l.count("prepare"), 0);
    });
    await lab(b, async (l) => {
      await l.edit((s) => {
        s.issued = true;
      });
      equal((await expect(l, "blocked")).phase, "enrollment");
      equal(l.count("federation.token.create"), 0);
    });
    await lab(b, async (l) => {
      await l.edit((s) => {
        s.guest.link = "refused";
      });
      equal((await expect(l, "blocked")).phase, "guest");
      equal(l.count("prepare"), 0);
    });
  },

  "reject stale, historical or inconsistent identity and runtime": (b) =>
    lab(b, async (l) => {
      await expect(l, "ready", "first");
      const row = l.record.live.instances[0];
      row.lastSeenAt = iso(now - 89999);
      await expect(l, "ready", "seen 89999 ms ago");
      for (const t of [now - 90000, now + 1]) {
        row.lastSeenAt = iso(t);
        await differs(l, "seen at " + (t - now));
      }
      l.hubClock = now - 200000;
      row.lastSeenAt = iso(l.hubClock);
      equal((await expect(l, "blocked", "hub clock")).phase, "enrollment");
      l.hubClock = now;
      row.lastSeenAt = iso();
      for (
        const [target, changes] of [
          [l.record, {
            name: "foreign",
            memberId: unique(),
            role: "hub",
            status: "offline",
          }],
          [l.record.fingerprint, {
            tls: false,
            remoteOnly: true,
            authMode: "none",
            swampVersion: "other",
            // Workers are allowed now; a count that is not one is not.
            workers: { total: -1 },
          }],
          [row, {
            instanceId: unique(),
            runtime: { startedAt: l.started, ready: false },
          }],
          [l.record.live, { instances: [] }],
        ] as const
      ) {
        for (const [key, value] of Object.entries(changes)) {
          const prev = Reflect.get(target, key);
          Reflect.set(target, key, value);
          await differs(l, key);
          Reflect.set(target, key, prev);
        }
      }
      await expect(l, "ready", "the Hub record is whole again");
      for (
        const [where, changes] of [
          ["link", {
            hubUrl: "http://127.0.0.1:2",
            memberId: unique(),
            state: "mismatched",
            hubName: "wrong",
          }],
          ["guest", {
            workflow: zero,
            behavior: zero,
            service: zero,
            binary: zero,
            link: "refused",
          }],
        ] as const
      ) {
        for (const [key, value] of Object.entries(changes)) {
          let prev: unknown;
          await l.edit((s) => {
            prev = Reflect.get(s[where], key);
            Reflect.set(s[where], key, value);
          });
          await differs(l, where + "." + key);
          await l.edit((s) => {
            Reflect.set(s[where], key, prev);
          });
        }
      }
      for (const key of ["tls", "authenticated", "ready"]) {
        await l.edit((s) => {
          s.probePatch = { [key]: false };
        });
        equal((await expect(l, "blocked", key)).phase, "serve");
      }
      // The process changed between the two probes of one run.
      await l.edit((s) => {
        s.probePatch = { instanceId: unique() };
        s.probePatchOn = s.probes + 2;
      });
      equal((await expect(l, "blocked", "second probe")).phase, "visibility");
      await l.edit((s) => {
        s.probePatch = {};
        s.probePatchOn = 0;
      });
      await expect(l, "ready", "the member is whole again");
      await l.edit((s) => {
        s.grants.length = 0;
      });
      equal((await expect(l, "blocked", "grants gone")).phase, "install");
      equal(l.count("grant"), grants.length);
      equal(l.count("start"), 1);
    }),

  "claim lost between writes, checkpoint binding and input validation": (b) =>
    lab(b, async (l) => {
      for (
        const bad of [
          { token: unique() },
          { command: "exec" },
          { hub: "https://example.invalid" },
          { version: pin },
          { machineId: unique() },
          { providerBinding: zero },
          { planDigest: zero },
          { target: { ...l.target, host: "other" } },
          { target: { ...l.target, hostKeyFingerprint: "SHA256:" + zero } },
          { target: undefined },
        ]
      ) {
        equal((await l.run({ ...l.request, ...bad })).phase, "guard");
      }
      // The binding alone is not a request: the target is part of it.
      equal((await l.run(l.expected)).phase, "guard");
      const config = l.rig.config;
      for (
        const target of [
          { ...l.target, address: "bad host" },
          { ...l.target, address: "http://127.0.0.1:3/path" },
          { ...l.target, port: 0 },
          { ...l.target, user: "someone" },
          { ...l.target, hostKey: "ssh-ed25519" },
          { ...l.target, hostKeyFingerprint: l.target.hostKey },
          { ...l.target, key: l.secrets.key },
          { ...l.target, identityContent: l.secrets.key },
        ]
      ) {
        await assert.rejects(() =>
          initializeSimulation(
            l.rig.dir + "-invalid",
            { ...config, target } as unknown as typeof config,
          )
        );
      }
      for (
        const layout of [
          { ...config.layout, root: "relative/root" },
          { ...config.layout, root: config.layout.root + "/../x" },
          { ...config.layout, helper: "/bin/helper; rm -rf /" },
          { ...config.layout, owner: "Root User" },
        ]
      ) {
        await assert.rejects(() =>
          initializeSimulation(l.rig.dir + "-invalid", { ...config, layout })
        );
      }
      await assert.rejects(() =>
        initializeSimulation(
          l.rig.dir + "-live",
          { ...config, simulated: false } as unknown as typeof config,
        )
      );
      equal(l.calls.length, 0);
      l.onCall = (op) => {
        if (op === "put:club") l.claim = false;
      };
      await expect(l, "blocked");
      equal(l.calls.at(-1), "put:club");
      const count = l.calls.length;
      await expect(l, "blocked");
      equal(l.calls.length, count);
      l.claim = true;
      l.rig.config = { ...config, serviceRevision: zero };
      await expect(l, "blocked");
      equal(l.calls.length, count);
      // The journal is bound to the target: the same machine reached through
      // another fleet is another scope.
      const moved = { ...config.target, fleet: b.unpinnedFleet };
      l.rig.config = { ...config, target: moved };
      equal(
        (await l.run({ ...l.expected, target: moved })).status,
        "blocked",
      );
      equal(l.calls.length, count);
      l.rig.config = config;
      await Deno.writeTextFile(l.rig.dir + "/state.json", "{}");
      await expect(l, "blocked");
      equal(l.calls.length, count);
    }),

  "concurrent controllers cannot interleave effects": (b) =>
    lab(b, async (l) => {
      const results = await Promise.all([l.run(), l.run()]);
      assert.deepEqual(results.map((r) => r.status).sort(), [
        "blocked",
        "ready",
      ]);
      equal(l.count("mint"), 1);
    }),

  "reject wrong artifacts, guest architecture, grants and client": async (
    b,
  ) => {
    for (const field of ["archive", "workflow", "behavior"] as const) {
      await lab(b, async (l) => {
        l.rig.sources[field] = () => Promise.resolve(bytes("invalid"));
        equal((await expect(l, "blocked", field)).phase, "install");
        equal(l.count("activate"), 0);
      });
    }
    await lab(b, async (l) => {
      await l.edit((s) => {
        s.guest.arch = "arm64";
      });
      equal((await expect(l, "blocked")).phase, "guest");
      equal(l.count("prepare"), 0);
    });
    await lab(b, async (l) => {
      await l.edit((s) => {
        s.grants.push("admin access:*");
      });
      equal((await expect(l, "blocked")).phase, "install");
      equal(l.count("mint"), 0);
    });
    await lab(b, async (l) => {
      l.onCall = async (op) => {
        if (op === "probe") {
          await Deno.writeTextFile(l.root + "/access", unique());
        }
      };
      equal((await expect(l, "blocked")).phase, "serve");
      equal(l.count("remove-join"), 0);
    });
  },

  // Was: bad receipts, exec result fields and redirects of the guest-agent
  // API. Over SSH: a copy that fails on the member, a command that exits
  // non-zero, writes to standard error, prints no JSON or is killed, a fleet
  // that pins another host key, one that pins none, and a target that is not
  // the fleet's host.
  "reject failed copies, exec failures and a wrong or unpinned host key":
    async (b) => {
      await lab(b, async (l) => {
        // A directory is in the way: the atomic rename refuses it.
        l.after = async (op) => {
          if (op === "prepare") await Deno.mkdir(l.root + "/release.0");
        };
        equal((await expect(l, "blocked")).phase, "install");
        equal(l.calls.at(-1), "put:release.0");
        equal(l.count("activate"), 0);
      });
      await lab(b, async (l) => {
        for (const fault of ["exit", "stderr", "garbage", "signal"] as const) {
          await l.edit((s) => {
            s.fault = fault;
          });
          const before = l.calls.length;
          equal((await expect(l, "blocked", fault)).phase, "guest", fault);
          assert.deepEqual(l.calls.slice(before), ["verify", "inspect"]);
        }
        await l.edit((s) => {
          s.fault = "";
        });
        await expect(l, "ready");
      });
      // The member's own state shows that no command changed it.
      const untouched = async (l: Lab) => {
        const s = await l.member();
        assert(s.guest.scope === null && !await l.has("club"));
      };
      await lab(b, async (l) => {
        equal((await expect(l, "blocked", "wrong key")).phase, "guest");
        assert.deepEqual(l.calls, ["verify", "inspect"]);
        await untouched(l);
      }, { fleet: b.wrongKeyFleet });
      const stranger = await fingerprint(
        "ssh-ed25519 " + new Uint8Array(51).fill(7).toBase64(),
      );
      for (
        const change of [
          { fleet: b.unpinnedFleet },
          { address: "127.0.0.2" },
          { port: b.target.port === 22 ? 2222 : 22 },
          { host: "elsewhere" },
          { hostKeyFingerprint: stranger },
        ]
      ) {
        await lab(b, async (l) => {
          const note = JSON.stringify(change);
          equal((await expect(l, "blocked", note)).phase, "guard", note);
          assert.deepEqual(l.calls, ["verify"]);
          await untouched(l);
        }, change);
      }
    },

  // Was: a stalled HTTP body. Over SSH: a command that never returns.
  "absolute deadline includes a stalled command": (b) =>
    lab(b, async (l) => {
      await l.edit((s) => {
        s.fault = "stall";
      });
      await b.reserve?.(10);
      l.rig.deadlineMs = 1500;
      const started = performance.now();
      equal((await expect(l, "blocked")).phase, "guest");
      assert(performance.now() - started < 10000, "the deadline held");
      assert.deepEqual(l.calls, ["verify", "inspect"]);
      // A deadline out of range is refused before any dispatch.
      for (const deadlineMs of [0, -1, 1.5, 900001]) {
        l.rig.deadlineMs = deadlineMs;
        equal((await expect(l, "blocked")).phase, "guard");
      }
      equal(l.calls.length, 2);
    }),

  // The provider's fresh view is now a machine with an SSH target, where it
  // was a Nox VM with a guest agent.
  "fresh inspect and final claim check on each dispatch": (b) =>
    lab(b, async (l) => {
      let current = true;
      let observations = 0;
      let fault = {};
      let claimed = l.target;
      l.rig.withVerifiedTarget = targetGuard(l.rig.config, async (fn) => {
        check(!l.active);
        l.active = true;
        try {
          return await fn({
            planDigest: l.expected.planDigest,
            target: claimed,
            inspect: () => {
              observations++;
              return Promise.resolve({
                ...l.expected,
                status: "owned",
                state: "running",
                ssh: l.target,
                ...fault,
              });
            },
            current: () => Promise.resolve(current),
          });
        } finally {
          l.active = false;
        }
      });
      const faults = [
        { status: "absent" },
        { state: "stopped" },
        { state: "pending" },
        { ssh: undefined },
        { ssh: { ...l.target, host: "other" } },
        { ssh: { ...l.target, address: "127.0.0.2" } },
        { ssh: { ...l.target, hostKeyFingerprint: "SHA256:" + zero } },
        { ssh: { ...l.target, key: { vault: "other", key: "key" } } },
        { machineId: unique() },
        { providerBinding: zero },
        { planDigest: zero },
      ];
      for (fault of faults) await expect(l, "blocked", JSON.stringify(fault));
      equal(observations, faults.length);
      fault = {};
      claimed = { ...l.target, fleet: b.unpinnedFleet };
      await expect(l, "blocked", "claimed target");
      equal(observations, faults.length);
      claimed = l.target;
      current = false;
      await expect(l, "blocked", "claim lost");
      equal(l.calls.length, 0);
      current = true;
      observations = 0;
      l.onCall = (op) => {
        if (op === "federation.token.create") fault = { machineId: unique() };
      };
      await expect(l, "blocked", "machine changed");
      equal(l.calls.at(-1), "federation.token.create");
      equal(observations, l.calls.length + 1);
      assert(!await l.has("join"));
    }),

  // Runs inside swamp, in one execution: see composed() in lab_behavior.ts.
  "behavior writes a sanitized observation only under composition": async (
    b,
  ) => {
    assert(b.compose, "the bench runs composed behaviors");
    const result = await b.compose();
    equal(result.status, "ready");
    // A whole first bootstrap and a repeat fit in that one execution. The
    // count is of the repeat, which went through the test's tap.
    assert(Number(result.calls) > 10, "the repeat reached the member");
  },

  "guest digest, extraction and version failures never activate": async (
    b,
  ) => {
    for (const phase of ["assemble", "extract", "version"]) {
      await lab(b, async (l) => {
        await l.edit((s) => {
          s.alter[phase] = phase === "version"
            ? "swamp other"
            : { sha256: zero };
        });
        equal((await expect(l, "blocked", phase)).phase, "install");
        equal(l.calls.at(-1), phase);
        equal(l.count("activate"), 0);
        equal(l.count("put:club"), 0);
      });
    }
  },

  "a Hub read consuming the entire deadline still leaves enrollment pending": (
    b,
  ) =>
    lab(b, async (l) => {
      await b.reserve?.(10);
      l.rig.deadlineMs = 3000;
      l.rig.hubTransport = () => new Promise(() => {});
      const result = await l.run();
      equal(result.enrollment, "pending");
      equal(result.reason, "hub-unavailable");
      assert.deepEqual(l.calls, ["verify", "inspect"]);
    }),

  "runtime-only credential source failure is never forwarded": (b) =>
    lab(b, async (l) => {
      l.rig.sources.secret = () => Promise.reject(new Error(l.secrets.signin));
      equal((await expect(l, "blocked")).phase, "install");
      equal(l.count("activate"), 1);
      equal(l.count("start"), 0);
    }),

  "refuse unexpected origin, peer or grant on retry": (b) =>
    lab(b, async (l) => {
      await expect(l, "ready");
      await l.edit((s) => {
        s.guest.configuredHub = "http://127.0.0.1:2";
      });
      equal((await expect(l, "blocked", "origin")).phase, "guest");
      await l.edit((s) => {
        s.guest.configuredHub = hub;
      });
      l.record.live.instances.push({
        ...l.record.live.instances[0],
        instanceId: unique(),
      });
      equal((await expect(l, "blocked", "peer")).phase, "visibility");
      l.record.live.instances.pop();
      await l.edit((s) => {
        s.grants.push("admin access:*");
      });
      equal((await expect(l, "blocked", "grant")).phase, "install");
      equal(l.count("federation.token.create"), 1);
    }),
};
