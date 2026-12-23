/**
 * Offline SSH harness: a bubblewrap sandbox with no network, an sshd on its
 * loopback with throwaway keys, and a scratch swamp repo that holds the pinned
 * `@swamp/ssh`. Nothing runs as root and nothing outlives the sandbox.
 */
import assert from "node:assert/strict";
import { fingerprint, KEY_MATERIAL } from "./contract.ts";

/** The `@swamp/ssh` release every package here is tested against. */
export const SSH_EXTENSION = { name: "@swamp/ssh", version: "2026.11.26.1" };

const MARKER = "SSH_HARNESS_SANDBOX";
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** True inside {@link sandbox}. */
export function insideSandbox() {
  return Deno.env.get(MARKER) === "1";
}

/** The checkout that holds the pulled `@swamp/ssh` (the repo root here). */
export function repoRoot() {
  return new URL("../../../../", import.meta.url).pathname;
}

/** Checkouts that may hold the pulled extension: this one, then the main one. */
function checkouts() {
  const roots = [repoRoot()];
  try {
    const link = Deno.readTextFileSync(repoRoot() + ".git");
    const main = /^gitdir: (.+)\/\.git\/worktrees\//.exec(link);
    if (main) roots.push(main[1] + "/");
  } catch { /* not a worktree */ }
  return roots;
}

function binary(name: string) {
  for (const dir of ["/usr/sbin", "/usr/bin", "/sbin", "/bin"]) {
    try {
      if (Deno.statSync(dir + "/" + name).isFile) return dir + "/" + name;
    } catch { /* next */ }
  }
  throw new Error(name + " is not installed");
}

/** The loopback addresses a sandboxed script may reach. */
export const LOOPBACK = Array.from(
  { length: 63 },
  (_, i) => "127.0.0." + (i + 1),
);

/**
 * The sandbox's writable directory: a tmpfs of its own. swamp syncs every
 * write to disk, which a directory that is thrown away has no use for, and
 * on a VM's network disk those syncs are most of a test's time (100 to 200 ms
 * each). It costs memory: some 20 MB a sandbox, and 0.3 GB for each swamp
 * release a scenario installs. `SSH_HARNESS_DISK=1` keeps it on disk instead.
 */
function storage(dir: string) {
  return Deno.env.get("SSH_HARNESS_DISK") === "1" ? ["--bind", dir, dir] : [
    "--perms",
    "0700",
    "--tmpfs",
    dir,
    "--dir",
    dir + "/home",
    "--dir",
    dir + "/config",
  ];
}

/**
 * Run a Deno script in a new user, network and PID namespace. Its loopback is
 * its own, the host file system is read-only, and its one writable directory
 * is gone when it ends. Every process it started ends with it.
 */
export async function sandbox(
  script: string | URL,
  args: string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = (name: string) => Deno.env.get(name);
  const home = env("HOME")!;
  const dir = await Deno.makeTempDir({ prefix: "ssh-harness-" });
  const config = env("SWAMP_CONFIG_DIR") ?? home + "/.config/swamp";
  // swamp checks the cached sign-in before it loads a local extension.
  const auth = [];
  for (const file of ["auth.json", "auth_verified.json"]) {
    try {
      await Deno.stat(config + "/" + file);
      auth.push("--ro-bind", config + "/" + file, dir + "/config/" + file);
    } catch { /* signed out: the repo commands say so themselves */ }
  }
  try {
    await Deno.mkdir(dir + "/home");
    await Deno.mkdir(dir + "/config");
    const result = await new Deno.Command(binary("bwrap"), {
      args: [
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/run",
        "--dir",
        "/run/sshd",
        ...storage(dir),
        ...auth,
        "--clearenv",
        "--setenv",
        "HOME",
        dir + "/home",
        "--setenv",
        "PATH",
        env("PATH")!,
        "--setenv",
        "TMPDIR",
        dir,
        "--setenv",
        "SWAMP_HOME",
        env("SWAMP_HOME") ?? home + "/.swamp",
        "--setenv",
        "SWAMP_CONFIG_DIR",
        dir + "/config",
        "--setenv",
        "DENO_DIR",
        env("DENO_DIR") ?? home + "/.cache/deno",
        "--setenv",
        "SWAMP_NO_TELEMETRY",
        "1",
        "--setenv",
        "SWAMP_NO_INBOX_NOTICE",
        "1",
        "--setenv",
        MARKER,
        "1",
        Deno.execPath(),
        "run",
        "--cached-only",
        "--allow-read",
        "--allow-write=" + dir,
        // Loopback only: 127.0.0.1, and the addresses of machines of their
        // own (Sshd.start `address`).
        "--allow-net=" + LOOPBACK.join(","),
        "--allow-env",
        "--allow-run",
        script instanceof URL ? script.pathname : script,
        ...args,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code: result.code,
      stdout: text(result.stdout),
      stderr: text(result.stderr),
    };
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function run(command: string, args: string[], stdin?: string) {
  const child = new Deno.Command(command, {
    args,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }
  const result = await child.output();
  return {
    success: result.success,
    code: result.code,
    stdout: text(result.stdout),
    stderr: text(result.stderr),
  };
}

/** A throwaway ed25519 key pair. The private half never leaves the sandbox. */
export interface KeyPair {
  privateKey: string;
  /** `ssh-ed25519 AAAA...`, without a comment. */
  publicKey: string;
  fingerprint: string;
}

export async function generateKey(dir: string, name: string) {
  const path = dir + "/" + name;
  const made = await run(binary("ssh-keygen"), [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "",
    "-f",
    path,
  ]);
  assert(made.success, "ssh-keygen failed");
  const publicKey = (await Deno.readTextFile(path + ".pub")).trim();
  const pair: KeyPair = {
    privateKey: await Deno.readTextFile(path),
    publicKey,
    fingerprint: await fingerprint(publicKey),
  };
  return { path, pair };
}

/**
 * The lines of a private key that identify it. Compare by line, so a key that
 * was re-wrapped or JSON-escaped is still found.
 */
const ANY_KEY = KEY_MATERIAL;

export function keyLines(privateKey: string) {
  return privateKey.split(/\r?\n/).map((l) => l.trim()).filter((l) =>
    l.length >= 32 && !l.startsWith("-----")
  );
}

/** An sshd on the sandbox's loopback that accepts the keys it is given. */
export class Sshd {
  readonly user: string;
  /** Holds the throwaway keys. Leave it out of an audit. */
  readonly dir: string;
  #child: Deno.ChildProcess;
  #dir: string;
  #keys = 0;

  private constructor(
    dir: string,
    child: Deno.ChildProcess,
    user: string,
    readonly port: number,
    /** The host's public key line, for `hostKeys`. */
    readonly hostKey: string,
    /** `SHA256:...` of {@link hostKey}. */
    readonly hostKeyFingerprint: string,
    /** Where it listens: 127.0.0.1 unless it was given its own. */
    readonly address = "127.0.0.1",
  ) {
    this.#dir = dir;
    this.dir = dir;
    this.#child = child;
    this.user = user;
  }

  /**
   * `name` makes a second sshd its own directory. `config` lines go first,
   * so they win over the defaults (sshd takes a keyword's first value), as
   * `AllowTcpForwarding yes` for a jump host or `SetEnv PATH=...`.
   */
  static async start(
    base: string,
    options: {
      name?: string;
      config?: string[];
      /** A loopback address of its own, as another machine has. */
      address?: string;
      /** A port of its own; a free one when not set. */
      port?: number;
      /**
       * `/etc/machine-id` as this machine has it: sshd and everything it
       * starts run in a mount namespace of their own (a nested bubblewrap)
       * that shows this value there, as on another machine.
       */
      machineId?: string;
      /**
       * With `machineId`: directories of this machine's own, each mounted
       * over a path the sandbox has (`[source, path]`), so paths the
       * machines share hold what is this machine's.
       */
      binds?: [string, string][];
    } = {},
  ): Promise<Sshd> {
    assert(insideSandbox(), "the harness sshd only starts inside sandbox()");
    const dir = base + "/" + (options.name ?? "sshd");
    await Deno.mkdir(dir, { mode: 0o700 });
    const host = await generateKey(dir, "host_key");
    await Deno.writeTextFile(dir + "/authorized_keys", "", { mode: 0o600 });
    const address = options.address ?? "127.0.0.1";
    let port = options.port;
    if (port === undefined) {
      const listener = Deno.listen({ hostname: address, port: 0 });
      port = (listener.addr as Deno.NetAddr).port;
      listener.close();
    }
    await Deno.writeTextFile(
      dir + "/sshd_config",
      [
        ...(options.config ?? []),
        "Port " + port,
        "ListenAddress " + address,
        "HostKey " + host.path,
        "PidFile none",
        "AuthorizedKeysFile " + dir + "/authorized_keys",
        "StrictModes no",
        "UsePAM no",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "PubkeyAuthentication yes",
        "AllowAgentForwarding no",
        "AllowTcpForwarding no",
        "X11Forwarding no",
        "PrintMotd no",
        "Subsystem sftp internal-sftp",
        "LogLevel VERBOSE",
        "",
      ].join("\n"),
    );
    const sshdArgs = [
      "-D",
      "-f",
      dir + "/sshd_config",
      "-E",
      dir + "/sshd.log",
    ];
    let command = binary("sshd");
    let args = sshdArgs;
    if (options.machineId !== undefined) {
      assert(/^[0-9a-f]{32}$/.test(options.machineId), "bad machine id");
      const file = dir + "/machine-id";
      await Deno.writeTextFile(file, options.machineId + "\n");
      // The sandbox's own writable directory stays writable; the rest is
      // what the sandbox sees, but /etc/machine-id.
      const writable = Deno.env.get("TMPDIR")!;
      const checkout = repoRoot();
      command = binary("bwrap");
      args = [
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/run",
        "--dir",
        "/run/sshd",
        // A /tmp of its own, writable, as a machine has (the sandbox's own
        // directory, which may be under it, is mounted again after).
        "--tmpfs",
        "/tmp",
        // A checkout under /tmp stays in sight: the member's doubles run
        // from it.
        ...(checkout.startsWith("/tmp/")
          ? ["--ro-bind", checkout, checkout]
          : []),
        "--bind",
        writable,
        writable,
        "--ro-bind",
        file,
        "/etc/machine-id",
        ...(options.binds ?? []).flatMap(([from, to]) => ["--bind", from, to]),
        binary("sshd"),
        ...sshdArgs,
      ];
    }
    const child = new Deno.Command(command, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const who = await run(binary("id"), ["-un"]);
    const sshd = new Sshd(
      dir,
      child,
      who.stdout.trim(),
      port,
      host.pair.publicKey,
      host.pair.fingerprint,
      address,
    );
    for (let i = 0; i < 100; i++) {
      try {
        (await Deno.connect({ hostname: address, port })).close();
        return sshd;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    await sshd.stop();
    throw new Error("sshd did not start: " + await sshd.log());
  }

  /** Make a new key pair and let it log in, as a provider does per machine. */
  async authorize(): Promise<KeyPair> {
    const { pair } = await generateKey(this.#dir, "user_key_" + this.#keys++);
    await Deno.writeTextFile(
      this.#dir + "/authorized_keys",
      pair.publicKey + "\n",
      { append: true },
    );
    return pair;
  }

  /** The public keys that may log in, in the order they were added. */
  async authorizedKeys() {
    return (await Deno.readTextFile(this.authorizedKeysFile)).split("\n")
      .filter((line) => line !== "");
  }

  get authorizedKeysFile() {
    return this.#dir + "/authorized_keys";
  }

  /** Fingerprints of the keys sshd accepted, in order. */
  async accepted() {
    return [
      ...(await this.log()).matchAll(
        /Accepted publickey for \S+ .* (SHA256:\S+)/g,
      ),
    ].map((m) => m[1]);
  }

  log() {
    return Deno.readTextFile(this.#dir + "/sshd.log");
  }

  async stop() {
    try {
      this.#child.kill("SIGTERM");
    } catch { /* already gone */ }
    await this.#child.status;
  }
}

/** A scratch swamp repo inside the sandbox, with the pinned `@swamp/ssh`. */
export class Repo {
  #secrets: string[] = [];

  private constructor(readonly dir: string) {}

  static async init(base: string, name = "repo"): Promise<Repo> {
    assert(insideSandbox(), "the harness repo only exists inside sandbox()");
    const repo = new Repo(base + "/" + name);
    await repo.#swamp(base, ["repo", "init", name, "--tool", "none"]);
    return repo;
  }

  /** Output that holds any of these lines fails the command that printed it. */
  protect(privateKey: string) {
    this.#secrets.push(...keyLines(privateKey));
  }

  async #swamp(
    cwd: string,
    args: string[],
    options: { stdin?: string; fail?: boolean } = {},
  ) {
    const child = new Deno.Command("swamp", {
      cwd,
      args: [...args, "--json"],
      signal: AbortSignal.timeout(120000),
      stdin: options.stdin === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    if (options.stdin !== undefined) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(options.stdin));
      await writer.close();
    }
    const result = await child.output();
    const out = text(result.stdout);
    const err = text(result.stderr);
    assert(!ANY_KEY.test(out) && !ANY_KEY.test(err), "key in CLI output");
    for (const line of this.#secrets) {
      assert(!out.includes(line) && !err.includes(line), "key in CLI output");
    }
    if (result.success === Boolean(options.fail)) {
      throw new Error(
        "swamp " + args.slice(0, 4).join(" ") + " exited " + result.code +
          ":\n" + out.slice(-4000) + err.slice(-4000),
      );
    }
    try {
      return JSON.parse(out);
    } catch {
      return { stdout: out, stderr: err };
    }
  }

  /** Run `swamp <args> --json` in the repo and return its parsed output. */
  swamp(args: string[], options: { stdin?: string; fail?: boolean } = {}) {
    return this.#swamp(this.dir, args, options);
  }

  /** Install the pulled `@swamp/ssh` sources as a local extension. */
  async installSsh() {
    const hint = "run `swamp extension pull " + SSH_EXTENSION.name + "@" +
      SSH_EXTENSION.version + "` in the checkout once (needs the network)";
    let pulled = "";
    let manifest;
    for (const root of checkouts()) {
      pulled = root + ".swamp/pulled-extensions/" + SSH_EXTENSION.name;
      try {
        manifest = await Deno.readTextFile(pulled + "/manifest.yaml");
        break;
      } catch { /* next checkout */ }
    }
    if (!manifest) {
      throw new Error(SSH_EXTENSION.name + " is not pulled: " + hint);
    }
    assert(
      new RegExp("^version: '?" + SSH_EXTENSION.version + "'?$", "m")
        .test(manifest),
      SSH_EXTENSION.name + " is not " + SSH_EXTENSION.version + ": " + hint,
    );
    await copyTree(pulled + "/models", this.dir + "/extensions/models/ssh");
  }

  /** Add a behavior type from source text. */
  async addModel(file: string, source: string) {
    const path = this.dir + "/extensions/models/" + file;
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(path, source);
  }

  /** Write a definition file as authored, expressions included. */
  async define(type: string, name: string, globalArguments: unknown) {
    const dir = this.dir + "/models/" + type;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      dir + "/" + name + ".yaml",
      JSON.stringify({
        type,
        id: crypto.randomUUID(),
        name,
        version: 1,
        tags: {},
        globalArguments,
        methods: {},
      }),
    );
  }

  /** Store a secret in a vault over stdin. */
  async putSecret(vault: string, key: string, value: string) {
    this.protect(value);
    await this.swamp(["vault", "put", vault, key], { stdin: value });
  }

  /** Copy source files into the repo as one local extension directory. */
  async addFiles(dir: string, files: (string | URL)[]) {
    const to = this.dir + "/extensions/models/" + dir;
    await Deno.mkdir(to, { recursive: true });
    for (const file of files) {
      const path = file instanceof URL ? file.pathname : file;
      await Deno.copyFile(path, to + path.slice(path.lastIndexOf("/")));
    }
  }

  /**
   * Fail if a private key, or a line of a protected one, is in any file under
   * `root`: data, logs, reports, definitions, run records and leftovers of
   * ssh itself. The vault's own store is encrypted, so it is read too.
   * `except` names directories that hold the harness's own key files.
   */
  audit(root = this.dir, except: string[] = []) {
    return settled(() => this.#audit(root, except));
  }
  async #audit(root: string, except: string[]) {
    let files = 0;
    for await (const path of walk(root)) {
      if (except.some((dir) => path.startsWith(dir + "/"))) continue;
      const content = text(await Deno.readFile(path));
      files++;
      assert(!ANY_KEY.test(content), "key material in " + path);
      for (const line of this.#secrets) {
        assert(!content.includes(line), "key material in " + path);
      }
    }
    return files;
  }
}

/**
 * Run a scan of files that running programs may still change. When a file
 * goes away between being listed and being read (as a database's write-ahead
 * log does when its program ends), what it held may have moved to a file read
 * before it: the whole scan starts again. After ten tries the error stands.
 */
export async function settled<T>(scan: () => Promise<T>): Promise<T> {
  for (let attempt = 1;; attempt++) {
    try {
      return await scan();
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound) || attempt >= 10) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile) yield path;
  }
}

async function copyTree(from: string, to: string) {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    if (entry.isDirectory) {
      await copyTree(from + "/" + entry.name, to + "/" + entry.name);
    } else await Deno.copyFile(from + "/" + entry.name, to + "/" + entry.name);
  }
}
