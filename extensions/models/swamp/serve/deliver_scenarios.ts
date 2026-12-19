/**
 * The delivery scenarios. They run in the harness sandbox against its sshd
 * (check_serve.ts). `run` is the `deliverSecret` method of the registered
 * serve behavior, inside swamp. `deliver` is the function under it, called
 * here where a test has to replace `ssh` to inject a fault.
 *
 * Every secret is a sentinel made at run time. check_serve.ts scans what the
 * runs left for each of them and for the private keys.
 */
import assert, { deepEqual, equal } from "node:assert/strict";
import type { SshTarget } from "../../provider/contract/contract.ts";
import {
  deliver,
  type Delivery,
  DeliveryError,
  type DeliveryRecord,
  type Failure,
} from "./deliver.ts";
import { maxPiece } from "./remote.ts";
import { bytes, digest } from "./state.ts";

export interface DeliveryBench {
  base: string;
  /** The account the sshd logs in as. It owns the member directories. */
  owner: string;
  target: SshTarget;
  /** The same machine with another key: the member a worker token is from. */
  sourceTarget: SshTarget;
  /** A host key the sshd does not have. */
  otherHostKey: { publicKey: string; fingerprint: string };
  /** The private key of `target`, for calls made outside swamp. */
  keyFile: string;
  /** A private key the sshd does not accept. */
  strangerKeyFile: string;
  vault: string;
  secrets: Record<string, string>;
  /** Run `deliverSecret` in swamp and read back the record it wrote. */
  run(input: Record<string, unknown>): Promise<{
    success: boolean;
    out: string;
    record: DeliveryRecord | null;
  }>;
  /** Fingerprints of the keys the sshd accepted so far. */
  accepted(): Promise<string[]>;
  fingerprints: { target: string; source: string };
}

/** A member's private directory, 0700, and a file that prints a sentinel. */
async function place(b: DeliveryBench) {
  const home = b.base + "/members/" + crypto.randomUUID();
  const dir = home + "/root";
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  await Deno.chmod(dir, 0o700);
  return {
    home,
    dir,
    path: (name: string) => dir + "/" + name,
    names: async () =>
      (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort(),
    /** A file outside the scan that holds a sentinel for a command to print. */
    async holding(name: string) {
      const file = dir + "/source-" + name;
      await Deno.writeTextFile(file, b.secrets[name], { mode: 0o600 });
      return file;
    },
    /** An executable outside the member directory. */
    async tool(name: string, source: string) {
      const file = home + "/" + name;
      await Deno.writeTextFile(file, source, { mode: 0o700 });
      return file;
    },
  };
}
// Deno.symlink wants unscoped write access, which the sandbox does not give.
async function symlink(to: string, at: string) {
  const made = await new Deno.Command("ln", { args: ["-s", to, at] }).output();
  assert(made.success, "ln failed");
}
const mode = async (path: string) => (await Deno.lstat(path)).mode! & 0o777;
const exists = (path: string) => Deno.lstat(path).then(() => true, () => false);

async function direct(
  b: DeliveryBench,
  request: Partial<Delivery> & Pick<Delivery, "file" | "data">,
) {
  return await deliver({
    target: b.target,
    key: await Deno.readTextFile(b.keyFile),
    timeoutMs: 30000,
    ...request,
  });
}
async function refused(
  code: Failure,
  run: () => Promise<unknown>,
): Promise<DeliveryError> {
  try {
    await run();
  } catch (error) {
    assert(error instanceof DeliveryError, "not a delivery error");
    equal(error.code, code);
    equal(error.message, "secret delivery failed: " + code);
    return error;
  }
  throw new Error("the delivery was not refused: " + code);
}

export const deliveries: Record<string, (b: DeliveryBench) => Promise<void>> = {
  "deliver a vault value into a 0600 file in the owner's 0700 directory":
    async (b) => {
      const p = await place(b);
      const path = p.path("club");
      const before = (await b.accepted()).length;
      const ran = await b.run({
        target: b.target,
        path,
        owner: b.owner,
        source: { kind: "vault", vault: b.vault, key: "vaulted" },
      });
      assert(ran.success, "the delivery failed");
      // The record: the path, the digest, the outcome. Nothing else.
      deepEqual(ran.record, {
        path,
        sha256: await digest(bytes(b.secrets.vaulted)),
        outcome: "delivered",
      });
      equal(await Deno.readTextFile(path), b.secrets.vaulted);
      equal(await mode(path), 0o600);
      equal(await mode(p.dir), 0o700);
      const stat = await Deno.lstat(path);
      assert(stat.isFile && stat.nlink === 1);
      // The owner is the login user, who made the directory.
      equal(stat.uid, (await Deno.lstat(p.dir)).uid);
      equal(stat.uid, (await Deno.lstat(b.base)).uid);
      deepEqual(await p.names(), ["club"]);
      // One session, with the target's own key from the vault.
      deepEqual((await b.accepted()).slice(before), [b.fingerprints.target]);
    },

  "deliver the output of a command on the Hub": async (b) => {
    const p = await place(b);
    const path = p.path("join");
    const ran = await b.run({
      target: b.target,
      path,
      owner: b.owner,
      // The token is what the command prints. It is in no argument.
      source: { kind: "hub", argv: ["/bin/cat", await p.holding("hubtoken")] },
    });
    assert(ran.success, "the delivery failed");
    deepEqual(ran.record, {
      path,
      sha256: await digest(bytes(b.secrets.hubtoken)),
      outcome: "delivered",
    });
    equal(await Deno.readTextFile(path), b.secrets.hubtoken);
    equal(await mode(path), 0o600);
    assert(!ran.out.includes(b.secrets.hubtoken));
  },

  "deliver the output of a command on another member over SSH": async (b) => {
    const p = await place(b);
    const path = p.path("worker-token");
    const before = (await b.accepted()).length;
    const ran = await b.run({
      target: b.target,
      path,
      owner: b.owner,
      source: {
        kind: "member",
        target: b.sourceTarget,
        // An argument with a space and a quote reaches the member whole.
        argv: [
          "/bin/sh",
          "-c",
          'cat "$1"',
          "it's a token",
          await p.holding(
            "workertoken",
          ),
        ],
      },
    });
    assert(ran.success, "the delivery failed");
    deepEqual(ran.record, {
      path,
      sha256: await digest(bytes(b.secrets.workertoken)),
      outcome: "delivered",
    });
    equal(await Deno.readTextFile(path), b.secrets.workertoken);
    // The source member with its key, then the destination with its own.
    deepEqual((await b.accepted()).slice(before), [
      b.fingerprints.source,
      b.fingerprints.target,
    ]);
  },

  "replace a file atomically and leave nothing beside it": async (b) => {
    const p = await place(b);
    const file = { path: p.path("key"), mode: "0600" as const, owner: b.owner };
    const first = await direct(b, { file, data: bytes(b.secrets.old) });
    equal(first.sha256, await digest(bytes(b.secrets.old)));
    const inode = (await Deno.lstat(file.path)).ino;
    // A reader that opened the old file keeps the old bytes, whole.
    const open = await Deno.open(file.path);
    try {
      const second = await direct(b, { file, data: bytes(b.secrets.direct) });
      deepEqual(second, {
        path: file.path,
        sha256: await digest(bytes(b.secrets.direct)),
      });
      const held = new Uint8Array(100);
      const n = await open.read(held);
      equal(new TextDecoder().decode(held.subarray(0, n!)), b.secrets.old);
    } finally {
      open.close();
    }
    assert((await Deno.lstat(file.path)).ino !== inode, "written in place");
    equal(await Deno.readTextFile(file.path), b.secrets.direct);
    equal(await mode(file.path), 0o600);
    deepEqual(await p.names(), ["key"]);
    // The largest secret, and binary bytes.
    const big = crypto.getRandomValues(new Uint8Array(65536));
    equal((await direct(b, { file, data: big })).sha256, await digest(big));
    deepEqual(await Deno.readFile(file.path), big);
    await refused(
      "invalid",
      () => direct(b, { file, data: new Uint8Array(65537) }),
    );
    await refused("invalid", () => direct(b, { file, data: bytes("") }));
    // A file that holds no secret may be larger, up to its own cap.
    const piece = new Uint8Array(200000).fill(7);
    equal(
      (await direct(b, { file, data: piece, limit: piece.length })).sha256,
      await digest(piece),
    );
    deepEqual(await Deno.readFile(file.path), piece);
    await refused(
      "invalid",
      () => direct(b, { file, data: piece, limit: piece.length - 1 }),
    );
    await refused(
      "invalid",
      () => direct(b, { file, data: big, limit: maxPiece + 1 }),
    );
  },

  "refuse a symlink, a wide mode and a foreign owner": async (b) => {
    const data = bytes(b.secrets.direct);
    const file = (path: string, owner = b.owner) => ({
      path,
      mode: "0600" as const,
      owner,
    });
    const nothingSent = async (code: Failure, path: string) => {
      const error = await refused(
        code,
        () => direct(b, { file: file(path), data }),
      );
      equal(error.sent, 0);
    };
    // The file is a symlink, to a file the owner could write.
    const p = await place(b);
    const elsewhere = p.home + "/elsewhere";
    await Deno.writeTextFile(elsewhere, "untouched", { mode: 0o600 });
    await symlink(elsewhere, p.path("club"));
    await nothingSent("refused-file", p.path("club"));
    equal(await Deno.readTextFile(elsewhere), "untouched");
    assert((await Deno.lstat(p.path("club"))).isSymlink);
    // A dangling symlink is one too.
    await symlink(p.home + "/absent", p.path("ca"));
    await nothingSent("refused-file", p.path("ca"));
    assert(!(await exists(p.home + "/absent")));
    // The directory is reached through a symlink.
    await symlink(p.dir, p.home + "/link");
    await nothingSent("refused-directory", p.home + "/link/key");
    // A file with a wider mode, with a second link, or that is a directory.
    await Deno.writeTextFile(p.path("wide"), "old", { mode: 0o644 });
    await Deno.chmod(p.path("wide"), 0o644);
    await nothingSent("refused-file", p.path("wide"));
    equal(await Deno.readTextFile(p.path("wide")), "old");
    await Deno.writeTextFile(p.path("linked"), "old", { mode: 0o600 });
    await Deno.link(p.path("linked"), p.home + "/second-link");
    await nothingSent("refused-file", p.path("linked"));
    await Deno.mkdir(p.path("dir"), { mode: 0o700 });
    await nothingSent("refused-file", p.path("dir"));
    deepEqual(await p.names(), ["ca", "club", "dir", "linked", "wide"]);
    // A directory with a wider mode, and one that is not there.
    for (const wide of [0o750, 0o755, 0o701]) {
      await Deno.chmod(p.dir, wide);
      await nothingSent("refused-directory", p.path("key"));
    }
    await Deno.chmod(p.dir, 0o700);
    await nothingSent("refused-directory", p.dir + "/absent/key");
    assert(!(await exists(p.path("key"))));
    // A directory that belongs to another account: the system's, not ours.
    await nothingSent("refused-directory", "/usr/lib/key");
    // An owner the login user is not. deliver_test.ts covers the foreign
    // owner the machine itself reports, which the sandbox cannot make.
    const foreign = await refused(
      "refused-user",
      () => direct(b, { file: file(p.path("key"), "mallory"), data }),
    );
    equal(foreign.sent, 0);
    // Through the method, a refusal is the recorded outcome, with no digest.
    const q = await place(b);
    await symlink(elsewhere, q.path("club"));
    const ran = await b.run({
      target: b.target,
      path: q.path("club"),
      owner: b.owner,
      source: { kind: "vault", vault: b.vault, key: "vaulted" },
    });
    assert(!ran.success);
    deepEqual(ran.record, {
      path: q.path("club"),
      sha256: null,
      outcome: "refused-file",
    });
    equal(await Deno.readTextFile(elsewhere), "untouched");
  },

  "refuse a wrong host key before any byte is sent": async (b) => {
    const p = await place(b);
    const path = p.path("club");
    const wrong = {
      ...b.target,
      hostKey: b.otherHostKey.publicKey,
      hostKeyFingerprint: b.otherHostKey.fingerprint,
    };
    const before = (await b.accepted()).length;
    const ran = await b.run({
      target: wrong,
      path,
      owner: b.owner,
      source: { kind: "vault", vault: b.vault, key: "vaulted" },
    });
    assert(!ran.success);
    deepEqual(ran.record, { path, sha256: null, outcome: "host-key" });
    // ssh is replaced by one that notes what it was given on standard input.
    const seen = p.home + "/stdin-bytes";
    const ssh = await p.tool(
      "ssh",
      [
        "#!/bin/sh",
        '[ -p "' + seen + '.fifo" ] || mkfifo "' + seen + '.fifo"',
        // A background command's own standard input is /dev/null.
        "exec 3<&0",
        'tee "' + seen + '" <&3 > "' + seen + '.fifo" &',
        "exec 3<&-",
        'ssh "$@" < "' + seen + '.fifo"',
        "code=$?",
        "kill $! 2>/dev/null",
        "exit $code",
        "",
      ].join("\n"),
    );
    const file = { path, mode: "0600" as const, owner: b.owner };
    const data = bytes(b.secrets.direct);
    const error = await refused(
      "host-key",
      () => direct(b, { target: wrong, file, data, tools: { ssh } }),
    );
    equal(error.sent, 0);
    equal((await Deno.stat(seen)).size, 0);
    // The same ssh does note the bytes of a delivery to the right host.
    const control = { ...file, path: p.path("control") };
    await direct(b, { file: control, data, tools: { ssh } });
    assert((await Deno.stat(seen)).size > data.length);
    await Deno.remove(seen);
    await Deno.remove(control.path);
    // A fingerprint that is not the key's is refused with no connection.
    await refused(
      "host-key",
      () =>
        direct(b, {
          target: {
            ...b.target,
            hostKeyFingerprint: b.otherHostKey.fingerprint,
          },
          file,
          data,
        }),
    );
    // A member source with a wrong host key is never asked for its secret.
    const source = await b.run({
      target: b.target,
      path,
      owner: b.owner,
      source: {
        kind: "member",
        target: { ...wrong, key: b.sourceTarget.key },
        argv: ["/bin/cat", await p.holding("workertoken")],
      },
    });
    assert(!source.success);
    equal(source.record?.outcome, "host-key");
    // No session was opened but the control's, and nothing was written.
    deepEqual((await b.accepted()).slice(before), [b.fingerprints.target]);
    deepEqual(await p.names(), ["source-workertoken"]);
    // A key the machine does not accept.
    const stranger = await refused(
      "auth",
      async () =>
        direct(b, {
          key: await Deno.readTextFile(b.strangerKeyFile),
          file,
          data,
        }),
    );
    equal(stranger.sent, 0);
    await refused(
      "key",
      () => direct(b, { key: "not a private key", file, data }),
    );
  },

  "a digest mismatch replaces nothing": async (b) => {
    const p = await place(b);
    const file = {
      path: p.path("cert"),
      mode: "0600" as const,
      owner: b.owner,
    };
    await direct(b, { file, data: bytes(b.secrets.old) });
    // On its way to the machine the second line, the secret, loses a dash.
    const ssh = await p.tool(
      "ssh",
      "#!/bin/sh\nsed -u '2s/-/_/' | ssh \"$@\"\n",
    );
    const data = bytes(b.secrets.direct + "\n");
    const error = await refused(
      "digest-mismatch",
      () => direct(b, { file, data, tools: { ssh } }),
    );
    equal(error.sent, data.length);
    equal(await Deno.readTextFile(file.path), b.secrets.old);
    deepEqual(await p.names(), ["cert"]);
    // The same wrapper without the change delivers.
    const through = await p.tool(
      "ssh-through",
      '#!/bin/sh\nsed -u "" | ssh "$@"\n',
    );
    await direct(b, { file, data, tools: { ssh: through } });
    equal(await Deno.readTextFile(file.path), b.secrets.direct + "\n");
  },

  "a deadline ends a stalled source and a stalled delivery": async (b) => {
    const p = await place(b);
    const path = p.path("club");
    let started = performance.now();
    const ran = await b.run({
      target: b.target,
      path,
      owner: b.owner,
      source: { kind: "hub", argv: ["/bin/sleep", "60"] },
      timeoutSec: 2,
    });
    assert(!ran.success);
    deepEqual(ran.record, { path, sha256: null, outcome: "timeout" });
    assert(performance.now() - started < 30000, "the source was not ended");
    // An ssh that never answers.
    const stalled = await p.tool("ssh", "#!/bin/sh\nexec sleep 60\n");
    const file = { path, mode: "0600" as const, owner: b.owner };
    const data = bytes(b.secrets.direct);
    started = performance.now();
    const error = await refused(
      "timeout",
      () => direct(b, { file, data, timeoutMs: 1500, tools: { ssh: stalled } }),
    );
    equal(error.sent, 0);
    assert(performance.now() - started < 10000, "ssh was not ended");
    // A machine that takes the bytes and never reports what it wrote.
    const mute = await p.tool(
      "ssh-mute",
      '#!/bin/sh\necho "swamp-deliver ready"\nexec sleep 60\n',
    );
    const late = await refused(
      "timeout",
      () => direct(b, { file, data, timeoutMs: 1500, tools: { ssh: mute } }),
    );
    equal(late.sent, data.length);
    await refused("invalid", () => direct(b, { file, data, timeoutMs: 0 }));
    deepEqual(await p.names(), []);
  },

  "a failing source command delivers nothing": async (b) => {
    const p = await place(b);
    const path = p.path("join");
    const held = await p.holding("hubtoken");
    const before = (await b.accepted()).length;
    const sources = [
      // It prints the token and then fails.
      { kind: "hub", argv: ["/bin/sh", "-c", 'cat "$0"; exit 7', held] },
      { kind: "hub", argv: ["/bin/true"] },
      { kind: "hub", argv: [p.home + "/no-such-command"] },
      { kind: "vault", vault: b.vault, key: "no-such-key" },
    ];
    for (const [i, source] of sources.entries()) {
      const to = path + i;
      const ran = await b.run({
        target: b.target,
        path: to,
        owner: b.owner,
        source,
      });
      assert(!ran.success);
      deepEqual(ran.record, {
        path: to,
        sha256: null,
        outcome: "source-failed",
      });
      assert(!ran.out.includes(b.secrets.hubtoken));
    }
    // No session to the destination was opened for any of them.
    equal((await b.accepted()).length, before);
    const ran = await b.run({
      target: b.target,
      path,
      owner: b.owner,
      source: {
        kind: "member",
        target: b.sourceTarget,
        argv: ["/bin/sh", "-c", 'cat "$0"; exit 7', held],
      },
    });
    assert(!ran.success);
    equal(ran.record?.outcome, "source-failed");
    deepEqual((await b.accepted()).slice(before), [b.fingerprints.source]);
    deepEqual(await p.names(), ["source-hubtoken"]);
    // A request that is not the method's is refused whole, and not echoed.
    const bad = await b.run({
      target: b.target,
      path: path + "/../join",
      owner: b.owner,
      source: { kind: "hub", argv: ["/bin/cat", held] },
    });
    assert(!bad.success);
  },

  "ssh is given no secret, no key and no ssh_config": async (b) => {
    const p = await place(b);
    const log = p.home + "/ssh-log";
    // ssh, ssh-agent and ssh-add note their arguments and environment.
    const noting = (name: string) =>
      p.tool(
        name,
        '#!/bin/sh\n{ echo "' + name + '"; printf "%s\\n" "$@"; env; } >> "' +
          log + '"\nexec ' + name + ' "$@"\n',
      );
    const tools = {
      ssh: await noting("ssh"),
      sshAgent: await noting("ssh-agent"),
      sshAdd: await noting("ssh-add"),
    };
    const file = { path: p.path("key"), mode: "0600" as const, owner: b.owner };
    const key = await Deno.readTextFile(b.keyFile);
    await direct(b, { file, data: bytes(b.secrets.direct), tools });
    equal(await Deno.readTextFile(file.path), b.secrets.direct);
    const noted = await Deno.readTextFile(log);
    assert(!noted.includes(b.secrets.direct), "the secret reached a tool");
    for (const line of key.split("\n").filter((l) => l.length >= 32)) {
      assert(!noted.includes(line), "the key reached a tool's arguments");
    }
    for (
      const option of [
        "-F\n/dev/null",
        "StrictHostKeyChecking=yes",
        "GlobalKnownHostsFile=/dev/null",
        "ForwardAgent=no",
        "IdentitiesOnly=yes",
        "BatchMode=yes",
        "ControlPath=none",
      ]
    ) assert(noted.includes(option), option);
    // The tools get PATH and their own agent, and nothing of ours.
    assert(!/^(HOME|SWAMP_|SSH_ASKPASS|TMPDIR)/m.test(noted));
    // The per-call directory, with the agent socket, is gone.
    const socket = /IdentityAgent=(\S+)\/a\.sock/.exec(noted);
    assert(socket && !(await exists(socket[1])), "the agent directory stayed");
  },
};
