// Backup and restore against the real member helper, with no swamp and no
// SSH: `ssh` is a shim that runs the command here, `systemctl`, `curl`, `df`
// and `tar` are shims that a test can make fail. The real ones, with a real
// member, are in check_member.ts and the cluster's live rows.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { generateKey } from "../../provider/contract/ssh_harness.ts";
import { sshTarget } from "../../provider/contract/contract.ts";
import {
  acceptRestore,
  BackupError,
  restoreMember,
  revertRestore,
  takeBackup,
} from "./backup.ts";
import { linux, memberHost } from "../test_plan.ts";
import { memberHelper } from "./member_helper.ts";
import type { Runtime } from "./runtime.ts";
import {
  keyIdOf,
  type Manifest,
  readManifest,
  seal,
  SealError,
  verifySeal,
} from "./seal.ts";
import {
  bytes,
  digest,
  initializeSimulation,
  locked,
  release,
  scopeOf,
  type Settings,
} from "./state.ts";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const me = text(
  (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
).trim();
const SECRET = "hub-vault-key-" + "k".repeat(32);
const MARK = "member-secret-" + crypto.randomUUID();
const h = (c: string) => c.repeat(64);
const fails = async (code: string, fn: () => Promise<unknown>) => {
  const e = await assertRejects(fn);
  assert(
    (e instanceof BackupError || e instanceof SealError) && e.code === code,
    "wanted " + code + ", got " + e,
  );
};
const exists = (path: string) => Deno.lstat(path).then(() => true, () => false);

// ---- the file -------------------------------------------------------------

async function manifestOf(data: Uint8Array): Promise<Manifest> {
  return {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    hub: "https://hub.example.com",
    member: "m1",
    memberId: crypto.randomUUID(),
    machineId: crypto.randomUUID(),
    build: { version: release.version, binary: release.binary },
    size: data.length,
    sha256: await digest(data),
    unpacked: data.length,
    keyId: await keyIdOf(SECRET),
    salt: h("a"),
    about: { cluster: "demo" },
  };
}
const FRAME = 1024 * 1024;

Deno.test("a sealed file opens to what went in, at every frame boundary", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const size of [1, FRAME - 1, FRAME, FRAME + 1, 2 * FRAME, 2500000]) {
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = (i * 31 + (i >> 8)) & 255;
      const m = await manifestOf(data);
      const path = dir + "/" + size;
      await seal(path, SECRET, m, async (write) => {
        for (let at = 0; at < size; at += 65000) {
          await write(data.slice(at, at + 65000));
        }
      });
      assertEquals(await verifySeal(path, SECRET), m);
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a changed, cut, reordered or foreign file is refused, and shows nothing of the archive", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const data = new Uint8Array(3 * FRAME).fill(7);
    data.set(bytes(MARK), 100);
    const m = await manifestOf(data);
    const path = dir + "/good";
    await seal(path, SECRET, m, (write) => write(data));
    const good = await Deno.readFile(path);
    assert(!new TextDecoder("latin1").decode(good).includes(MARK));
    const start = good.indexOf(10) + 1;
    const bad = async (change: (b: Uint8Array) => Uint8Array) => {
      await Deno.writeFile(dir + "/bad", change(good.slice()));
      await fails("damaged", () => verifySeal(dir + "/bad", SECRET));
    };
    // One bit, in each frame and in the last tag.
    for (const at of [start, start + FRAME + 20, good.length - 1]) {
      await bad((b) => (b[at] ^= 1, b));
    }
    await bad((b) => b.slice(0, -1));
    await bad((b) => b.slice(0, start + 2 * (FRAME + 16)));
    await bad((b) => {
      const one = b.slice(start, start + FRAME + 16);
      b.copyWithin(start, start + FRAME + 16, start + 2 * (FRAME + 16));
      b.set(one, start + FRAME + 16);
      return b;
    });
    // The manifest is part of the key: a changed one opens nothing.
    await bad((b) => {
      const line = text(b.slice(0, start)).replace('"m1"', '"m2"');
      b.set(bytes(line));
      return b;
    });
    await bad(() => bytes("not a backup\n"));
    await fails("wrong-key", () => verifySeal(path, SECRET + "x"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a file that cannot be finished is removed: short copy, wrong bytes, full Hub disk", async () => {
  const dir = await Deno.makeTempDir();
  const write = Deno.FsFile.prototype.write;
  try {
    const data = new Uint8Array(FRAME * 2);
    const m = await manifestOf(data);
    const path = dir + "/f";
    await fails(
      "damaged",
      () => seal(path, SECRET, m, (w) => w(data.slice(1))),
    );
    await fails(
      "damaged",
      () => seal(path, SECRET, m, (w) => w(data.slice().fill(1))),
    );
    let writes = 0;
    Deno.FsFile.prototype.write = function (b: Uint8Array) {
      if (++writes > 1) {
        return Promise.reject(
          new Error("No space left on device (os error 28)"),
        );
      }
      return write.call(this, b as Uint8Array<ArrayBuffer>);
    };
    await fails("hub-space", () => seal(path, SECRET, m, (w) => w(data)));
    assert(!await exists(path));
  } finally {
    Deno.FsFile.prototype.write = write;
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- a member -------------------------------------------------------------

const shims: Record<string, string> = {
  // The serve "runs" while the file `running` is there.
  systemctl: `#!/bin/sh
echo "$*" >> "$RIG/calls"
case $1 in
daemon-reload) exit 0 ;;
is-active) [ -f "$RIG/running" ] ;;
stop) rm -f "$RIG/running" ;;
enable) [ ! -f "$RIG/no-start" ] && : > "$RIG/running" ;;
*) exit 1 ;;
esac
`,
  curl: `#!/bin/sh
[ -f "$RIG/running" ] && [ ! -f "$RIG/not-ready" ]
`,
  sleep: "#!/bin/sh\nexit 0\n",
  // Under sudo the helper believes it is root, and does the private
  // directory's work through runuser.
  sudo: `#!/bin/sh
[ "$1 $2" = "-n --" ] || exit 1
shift 2; ROOTED=1; export ROOTED; exec "$@"
`,
  id: `#!/bin/sh
[ -z "$ROOTED" ] || { [ "$1" = -u ] && echo 0 || echo root; exit; }
exec /usr/bin/id "$@"
`,
  runuser: `#!/bin/sh
[ "$1 $2 $3" = "-u ${me} --" ] || exit 1
[ -n "$ROOTED" ] || exit 1
shift 3; exec /usr/bin/env -u ROOTED "$@"
`,
  df: `#!/bin/sh
if [ -f "$RIG/full" ]; then
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\nx 9 8 1 99%% /\\n'
else exec /usr/bin/env -i PATH=/usr/bin:/bin df "$@"; fi
`,
  // The disk fills up while the archive is written.
  tar: `#!/bin/sh
if [ "$1" = -czf ] && [ -f "$RIG/tar-fails" ]; then
  [ ! -f "$RIG/running" ] || echo "copied while running" >> "$RIG/calls"
  printf part > "$2"; exit 2
fi
if [ "$1" = -czf ] && [ -f "$RIG/running" ]; then
  echo "copied while running" >> "$RIG/calls"
fi
exec /usr/bin/env -i PATH=/usr/bin:/bin tar "$@"
`,
};

interface Rig {
  dir: string;
  root: string;
  state: string;
  config: Settings;
  runtime: Runtime;
  scope: string;
  /** Replaces how `ssh` runs the command, once. */
  ssh: (script: string) => Promise<void>;
  flag: (name: string, on?: boolean) => Promise<void>;
  calls: () => Promise<string[]>;
  input: Record<string, unknown>;
}

async function rig(use: (r: Rig) => Promise<void>, sudo = false) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "bk-" }));
  try {
    for (const d of ["bin", "units", "libexec", "rig"]) {
      await Deno.mkdir(dir + "/" + d);
    }
    for (const [name, source] of Object.entries(shims)) {
      await Deno.writeTextFile(dir + "/bin/" + name, source, { mode: 0o755 });
    }
    const swamp = bytes(
      '#!/bin/sh\nprintf \'{\\n  "version": "' + release.version +
        "\"\\n}\\n'\n",
    );
    const { pair } = await generateKey(dir, "key");
    const target = sshTarget.parse({
      address: "192.0.2.10",
      port: 22,
      user: me,
      hostKey: pair.publicKey,
      hostKeyFingerprint: pair.fingerprint,
      key: { vault: "default", key: "member-key" },
      fleet: "members",
      host: "member",
    });
    const root = dir + "/root";
    const layout = {
      root,
      owner: me,
      helper: dir + "/libexec/helper",
      units: dir + "/units",
      ...sudo ? { sudo: true as const } : {},
    };
    const expected = {
      planDigest: h("1"),
      providerBinding: h("2"),
      machineId: crypto.randomUUID(),
    };
    const config: Settings = {
      simulated: true,
      expected,
      target,
      layout,
      hub: "http://127.0.0.1:1",
      hubName: "test-hub",
      member: "m1",
      workflowHash: h("3"),
      behaviorHash: h("4"),
      serviceRevision: h("5"),
      synthetic: {
        version: release.version,
        archiveSize: 1,
        archive: h("6"),
        binarySize: swamp.length,
        binary: await digest(swamp),
      },
    };
    const scope = await scopeOf(config);
    const state = dir + "/serve";
    await initializeSimulation(state, config);
    const memberId = crypto.randomUUID();
    await locked(state, config, async (j) => {
      for (
        const phase of [
          "installing",
          "client",
          "issuing",
          "staged",
          "configured",
          "started",
          "confirmed",
        ] as const
      ) {
        await j.advance({
          phase,
          ...["staged", "configured", "started", "confirmed"].includes(phase)
            ? { expires: 9e12 }
            : {},
          ...phase === "confirmed" ? { memberId } : {},
        });
      }
    });
    await Deno.writeTextFile(layout.helper, memberHelper(layout), {
      mode: 0o700,
    });
    // The member: what a serve leaves in its private directory.
    await Deno.mkdir(root, { mode: 0o700 });
    for (const d of ["repo/.swamp/data", "home/deno-cache", "config", "tmp"]) {
      await Deno.mkdir(root + "/" + d, { recursive: true, mode: 0o700 });
    }
    await Deno.writeFile(root + "/swamp", swamp, { mode: 0o700 });
    for (
      const [name, value] of Object.entries({
        ".scope": scope,
        "repo/.swamp/serve.yaml": "version: 2\n",
        "repo/.swamp/data/one": "before",
        "repo/.swamp/data/secret": MARK,
        "home/deno-cache/big": "x".repeat(1000),
        club: "club-old",
        signin: "SWAMP_SIGNIN_TOKEN=old\n",
        key: "key-old",
        cert: "cert-old",
        ca: "ca-old",
        access: "access-" + MARK,
      })
    ) await Deno.writeTextFile(root + "/" + name, value, { mode: 0o600 });
    await Deno.writeTextFile(dir + "/units/swamp-serve.service", "[Unit]\n");
    await Deno.writeTextFile(dir + "/rig/running", "");
    const env = {
      PATH: dir + "/bin:" + Deno.env.get("PATH"),
      RIG: dir + "/rig",
    };
    const ssh = (script: string) =>
      Deno.writeTextFile(
        dir + "/ssh",
        "#!/bin/sh\nfor c; do :; done\nPATH='" + env.PATH + "' RIG='" +
          env.RIG + "'\nexport PATH RIG\n" + script + "\n",
        { mode: 0o755 },
      );
    await ssh('exec /bin/sh -c "$c"');
    const printed: string[] = [];
    const runtime: Runtime = {
      dir: state,
      config,
      withVerifiedTarget: (_expected, dispatch) => dispatch(),
      sshKey: () => Promise.resolve(pair.privateKey),
      deliverSecret: async (_t, file, data) => {
        await Deno.writeFile(file.path, data, { mode: 0o600 });
      },
      sources: {
        secret: (name: string) => Promise.resolve(bytes(name + "-new")),
        archive: () => Promise.reject(new Error("no download")),
        workflow: () => Promise.reject(new Error("no workflow")),
        behavior: () => Promise.reject(new Error("no behavior")),
      } as unknown as Runtime["sources"],
      remote: {
        verify: () => Promise.resolve(),
        exec: async (_t, given, _ms, options) => {
          assertEquals(options?.sudo === true, sudo);
          const argv = sudo ? ["sudo", "-n", "--", ...given] : given;
          const out = await new Deno.Command("/usr/bin/env", {
            args: argv,
            env,
          }).output();
          printed.push(argv.join(" "), text(out.stdout));
          if (!out.success) throw new Error("exit " + out.code);
          return text(out.stdout);
        },
        copy: async (_t, file, data) => {
          await Deno.writeFile(file.path, data, { mode: 0o600 });
        },
      },
      tools: { ssh: dir + "/ssh" },
    };
    await use({
      dir,
      root,
      state,
      config,
      runtime,
      scope,
      ssh,
      flag: async (name, on = true) => {
        if (on) await Deno.writeTextFile(dir + "/rig/" + name, "");
        else await Deno.remove(dir + "/rig/" + name);
      },
      calls: async () =>
        (await Deno.readTextFile(dir + "/rig/calls").catch(() => ""))
          .split("\n").filter((c) => c && !c.startsWith("is-active")),
      input: { ...expected, target },
    });
    // What @swamp/ssh would have recorded holds nothing of the state.
    assert(!printed.join("\n").includes(MARK));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const data = (r: Rig) => r.root + "/repo/.swamp/data/one";
const leftovers = async (r: Rig) =>
  (await Array.fromAsync(Deno.readDir(r.root))).map((e) => e.name)
    .filter((n) => n.startsWith(".") && n !== ".scope").sort();
const back = (r: Rig, name = "b1") =>
  takeBackup(r.input, r.runtime, {
    id: crypto.randomUUID(),
    path: r.dir + "/" + name,
    secret: SECRET,
    about: { cluster: "demo" },
  });
const put = (r: Rig, run: string, options: Record<string, unknown> = {}) =>
  restoreMember(r.input, r.runtime, {
    path: r.dir + "/b1",
    secret: SECRET,
    run,
    replacing: () => Promise.resolve(),
    ...options,
  });

Deno.test(
  "a backup stops the serve for the copy, starts it again, and holds no plain secret",
  { ignore: !memberHost },
  async () => {
    await rig(async (r) => {
      const b = await back(r);
      assertEquals([b.running, b.down], [true, false]);
      assertEquals(await r.calls(), [
        "stop swamp-serve.service",
        "enable --now swamp-serve.service",
      ]);
      assertEquals(await leftovers(r), []);
      const file = await Deno.readFile(r.dir + "/b1");
      assert(!new TextDecoder("latin1").decode(file).includes(MARK));
      const m = await readManifest(r.dir + "/b1");
      assertEquals(m, b.manifest);
      assertEquals(m.build.version, release.version);
      assertEquals(m.about, { cluster: "demo" });
      // A serve that did not run is not started for it.
      await r.flag("running", false);
      const quiet = await back(r, "b2");
      assertEquals([quiet.running, quiet.down], [false, false]);
      assertEquals((await r.calls()).length, 2);
    });
  },
);

Deno.test(
  "a full member disk, a failed copy, a cut connection: the serve runs again, no file is left",
  { ignore: !memberHost },
  async () => {
    await rig(async (r) => {
      await r.flag("full");
      await fails("space", () => back(r));
      assertEquals(await r.calls(), [], "stopped before the room was checked");
      await r.flag("full", false);
      await r.flag("tar-fails");
      await fails("copy", () => back(r));
      await r.flag("tar-fails", false);
      assert(await exists(r.dir + "/rig/running"));
      // The connection ends in the middle of the bytes.
      await r.ssh('/bin/sh -c "$c" | head -c 100; exit 255');
      await fails("interrupted", () => back(r));
      assert(await exists(r.dir + "/rig/running"));
      assertEquals(await leftovers(r), []);
      for (const f of ["b1", "b1.part"]) assert(!await exists(r.dir + "/" + f));
      // It does not come back: the backup is good, and says so.
      await r.ssh('exec /bin/sh -c "$c"');
      await r.flag("not-ready");
      const b = await back(r);
      assertEquals(b.down, true);
      await r.flag("not-ready", false);
      // The next one starts what a failed start left stopped.
      assertEquals((await back(r, "b2")).down, false);
      assertEquals(await leftovers(r), []);
    });
  },
);

for (const sudo of [false, true]) {
  Deno.test(
    "a restore replaces the state, keeps the old one until accepted, and can put it back" +
      (sudo ? ", through sudo" : ""),
    { ignore: !memberHost },
    async () => {
      await rig(async (r) => {
        await back(r);
        await Deno.writeTextFile(data(r), "after");
        await Deno.writeTextFile(r.root + "/admin", "added later", {
          mode: 0o600,
        });
        const run = crypto.randomUUID();
        let replacing = 0;
        await put(r, run, {
          replacing: () => Promise.resolve(void replacing++),
        });
        assertEquals(replacing, 1);
        assertEquals(await Deno.readTextFile(data(r)), "before");
        assert(!await exists(r.root + "/admin"), "not in the backup");
        // The secret files are the Hub's of today; the serve is left stopped.
        assertEquals(await Deno.readTextFile(r.root + "/key"), "key-new");
        assertEquals(
          await Deno.readTextFile(r.root + "/home/deno-cache/big"),
          "x".repeat(1000),
        );
        assert(!await exists(r.dir + "/rig/running"));
        assertEquals(await leftovers(r), [".replaced", ".stopped"]);
        // No backup or second restore over an unfinished one.
        await fails("unfinished", () => back(r, "b2"));
        await fails(
          "other-run",
          () => revertRestore(r.input, r.runtime, crypto.randomUUID()),
        );
        for (const reverted of [true, false]) {
          assertEquals(await revertRestore(r.input, r.runtime, run), {
            reverted,
            running: true,
          });
          assertEquals(await Deno.readTextFile(data(r)), "after");
          assertEquals(
            await Deno.readTextFile(r.root + "/admin"),
            "added later",
          );
          assertEquals(await Deno.readTextFile(r.root + "/key"), "key-old");
          assertEquals(await leftovers(r), []);
        }
        // Again over an unfinished one, which is reverted first; then accepted.
        await put(r, run);
        const second = crypto.randomUUID();
        await put(r, second, { unfinished: run });
        for (let i = 0; i < 2; i++) {
          await acceptRestore(r.input, r.runtime, second);
          assertEquals(await Deno.readTextFile(data(r)), "before");
          assertEquals(await leftovers(r), []);
        }
      }, sudo);
    },
  );
}

Deno.test("a restore that cannot start leaves the member as it is", {
  ignore: !memberHost,
}, async () => {
  await rig(async (r) => {
    await back(r);
    await Deno.writeTextFile(data(r), "after");
    const before = await r.calls();
    const same = async () => {
      assertEquals(await Deno.readTextFile(data(r)), "after");
      assertEquals(await r.calls(), before);
      assertEquals(await leftovers(r), []);
      assert(await exists(r.dir + "/rig/running"));
    };
    const run = crypto.randomUUID();
    const good = await Deno.readFile(r.dir + "/b1");
    const replacing = () => Promise.reject(new Error("must not get here"));
    // Damaged on the Hub's disk.
    const damaged = good.slice();
    damaged[damaged.length - 30] ^= 1;
    await Deno.writeFile(r.dir + "/b1", damaged);
    await fails("damaged", () => put(r, run, { replacing }));
    await same();
    // Another member's, another build's.
    const m = await verifyInto(r, good);
    for (
      const [change, code] of [
        [{ member: "m2" }, "another-member"],
        [{ hub: "http://127.0.0.1:2" }, "another-member"],
        [
          { build: { ...m.build, version: "20200101.000000.0" } },
          "another-build",
        ],
      ] as const
    ) {
      await Deno.remove(r.dir + "/b1");
      const archive = new Uint8Array(10);
      await seal(
        r.dir + "/b1",
        SECRET,
        { ...m, size: 10, sha256: await digest(archive), ...change },
        (w) => w(archive),
      );
      await fails(code, () => put(r, run, { replacing }));
      await same();
    }
    await Deno.writeFile(r.dir + "/b1", good);
    // No room, and a connection cut in the middle.
    await r.flag("full");
    await fails("space", () => put(r, run, { replacing }));
    await r.flag("full", false);
    await same();
    await r.ssh('head -c 50 | /bin/sh -c "$c"; exit 255');
    await assertRejects(() => put(r, run, { replacing }), BackupError);
    await r.ssh('exec /bin/sh -c "$c"');
    await same();
    await put(r, run);
    assertEquals(await Deno.readTextFile(data(r)), "before");
  });
});
async function verifyInto(r: Rig, good: Uint8Array) {
  await Deno.writeFile(r.dir + "/b1", good);
  return await verifySeal(r.dir + "/b1", SECRET);
}

Deno.test(
  "a helper killed in a swap is put right by revert, wherever it stopped",
  { ignore: !memberHost },
  async () => {
    await rig(async (r) => {
      await back(r);
      await Deno.writeTextFile(data(r), "after");
      await Deno.writeTextFile(r.root + "/admin", "added later", {
        mode: 0o600,
      });
      const names = [
        "repo",
        "home",
        "config",
        "club",
        "signin",
        "key",
        "access",
      ];
      for (const stop of names) {
        const run = crypto.randomUUID();
        // `mv` kills the helper when it reaches this name.
        await Deno.writeTextFile(
          r.dir + "/bin/mv",
          '#!/bin/sh\ncase "$*" in *"/.incoming/state/' + stop +
            ' "*) kill -9 $PPID; exit 1 ;; esac\nexec /usr/bin/mv "$@"\n',
          { mode: 0o755 },
        );
        await assertRejects(() => put(r, run));
        await Deno.remove(r.dir + "/bin/mv");
        assertEquals(await revertRestore(r.input, r.runtime, run), {
          reverted: true,
          running: true,
        });
        assertEquals(await Deno.readTextFile(data(r)), "after", stop);
        for (const [f, v] of [["admin", "added later"], ["key", "key-old"]]) {
          assertEquals(await Deno.readTextFile(r.root + "/" + f), v, stop);
        }
        assertEquals(await leftovers(r), [], stop);
      }
    });
  },
);

// All of it gone, as on a new machine, takes the release's archive too: the
// cluster's live rows have it.
Deno.test(
  "a restore brings back what a repair cannot: the repo and the unit file",
  { ignore: !memberHost },
  async () => {
    for (const lost of ["repo", "unit"]) {
      await rig(async (r) => {
        await back(r);
        const unit = r.dir + "/units/swamp-serve.service";
        if (lost === "unit") await Deno.remove(unit);
        else {
          await r.flag("running", false);
          await Deno.remove(r.root + "/repo", { recursive: true });
        }
        const run = crypto.randomUUID();
        await put(r, run);
        assertEquals(await Deno.readTextFile(data(r)), "before", lost);
        assert(await exists(unit), lost);
        assert(!await exists(r.dir + "/rig/running"), lost);
        await acceptRestore(r.input, r.runtime, run);
        assertEquals(await leftovers(r), [], lost);
      });
    }
  },
);

// ---- another build --------------------------------------------------------

const helper = async (r: Rig, ...op: string[]) => {
  const out = await new Deno.Command("/bin/sh", {
    args: [r.config.layout.helper, r.scope, ...op],
    env: { PATH: r.dir + "/bin:" + Deno.env.get("PATH"), RIG: r.dir + "/rig" },
  }).output();
  assert(out.success, text(out.stdout));
  return JSON.parse(text(out.stdout));
};
Deno.test("binaries change places with the serve stopped, and back", {
  ignore: !linux,
}, async () => {
  await rig(async (r) => {
    const old = await Deno.readFile(r.root + "/swamp");
    const next = bytes("#!/bin/sh\necho newer\n");
    const [a, b] = [await digest(old), await digest(next)];
    const stage = () =>
      Deno.writeFile(r.root + "/swamp.new", next, { mode: 0o700 });
    const now = async () =>
      await digest(await Deno.readFile(r.root + "/swamp"));
    const running = () => exists(r.dir + "/rig/running");
    // Not the binary that was checked: nothing changes, the serve runs on.
    await Deno.writeTextFile(r.root + "/swamp.new", "other");
    assertEquals(await helper(r, "switch", b, a), { error: "binary-digest" });
    assertEquals([await now(), await running()], [a, true]);
    await Deno.remove(r.root + "/swamp.new");
    assertEquals(await helper(r, "switch", b, a), { error: "binary-digest" });
    assertEquals([await now(), await running()], [a, true]);
    // A helper killed between the copy it keeps and the exchange.
    await stage();
    await Deno.writeTextFile(
      r.dir + "/bin/mv",
      "#!/bin/sh\nkill -9 $PPID; exit 1\n",
      { mode: 0o755 },
    );
    await assertRejects(() => helper(r, "switch", b, a));
    await Deno.remove(r.dir + "/bin/mv");
    assertEquals(await now(), a);
    for (let i = 0; i < 2; i++) {
      assertEquals(await helper(r, "switch", b, a), { ok: true });
      assertEquals([await now(), await running()], [b, false]);
      assertEquals(await leftovers(r), []);
    }
    for (let i = 0; i < 2; i++) {
      assertEquals(await helper(r, "switch-back", a), { kept: true });
      assertEquals([await now(), await running()], [a, false]);
    }
    // None kept: it says so, and the archive is where it comes from.
    await stage();
    await helper(r, "switch", b, a);
    assertEquals(await helper(r, "discard"), { ok: true });
    assertEquals(await helper(r, "switch-back", a), { kept: false });
    assertEquals(await now(), b);
    for (const f of ["swamp.old", "swamp.new"]) {
      assert(!await exists(r.root + "/" + f), f);
    }
  });
});
