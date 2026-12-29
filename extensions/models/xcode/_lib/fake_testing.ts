/**
 * Stand-ins for Xcode's tools, for tests: shell scripts in a temporary
 * directory that log how they were called and do as a file beside them says.
 * git, df, du and pkill are the real ones.
 *
 * @module
 */
import { bin, grace } from "./tools.ts";
import { poll } from "./session.ts";

export const RUN_A = "11111111-1111-4111-8111-111111111111";
export const RUN_B = "22222222-2222-4222-8222-222222222222";
const UDID = "AAAAAAAA-0000-4000-8000-000000000000";

const runtimes = {
  runtimes: [{
    identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
    version: "26.5",
    platform: "iOS",
    isAvailable: true,
    supportedDeviceTypes: [
      { identifier: "type.iPhone-17-Pro", name: "iPhone 17 Pro" },
      { identifier: "type.iPhone-17", name: "iPhone 17" },
    ],
  }],
};

export const passing = {
  testNodes: [{
    nodeType: "Test Plan",
    name: "Sample",
    children: [
      bundle("UnitTests", "DoubleTests", ["testDouble()"]),
      bundle("UITests", "HomeUITests", ["testHome()", "testMenu()"]),
    ],
  }],
};

export function bundle(
  target: string,
  suite: string,
  tests: string[],
  result = "Passed",
) {
  return {
    nodeType: "Unit test bundle",
    name: target,
    children: [{
      nodeType: "Test Suite",
      name: suite,
      children: tests.map((name) => ({ nodeType: "Test Case", name, result })),
    }],
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A pretend Mac with a repository to test. */
export type FakeMac = {
  dir: string;
  root: string;
  lockDir: string;
  sha: string;
  /** How the tools were called, one line each. */
  calls(): Promise<string[]>;
  /** The simulators there are now, by name. */
  simulators(): Promise<string[]>;
  /** Make a simulator, as a run that crashed would have left one. */
  addSimulator(name: string): Promise<void>;
  /** The tests xcresulttool reports. */
  setTests(tree: unknown): Promise<void>;
  /** Shell run in place of a tool: xcodebuild gets its action as $action. */
  onXcodebuild(script: string): Promise<void>;
  onSwift(script: string): Promise<void>;
  onExport(script: string): Promise<void>;
  /** Clone the repository to where a run looks for it. */
  checkout(project: string, runId: string): Promise<string>;
  git(dir: string, ...args: string[]): Promise<string>;
};

export async function withMac(f: (mac: FakeMac) => Promise<void>) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "xcode" }));
  const saved = { ...bin }, ms = [grace.ms, poll.ms];
  grace.ms = 500;
  poll.ms = 50;
  const file = (name: string) => `${dir}/${name}`;
  const script = async (name: string, body: string) => {
    const path = file(name);
    await Deno.writeTextFile(
      path,
      `#!/bin/sh\nD=${quote(dir)}\necho "${name} $*" >> "$D/calls"\n${body}\n`,
    );
    await Deno.chmod(path, 0o755);
    return path;
  };
  const git = async (cwd: string, ...args: string[]) => {
    const out = await new Deno.Command(saved.git, {
      args: ["-C", cwd, ...args],
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).output();
    const text = new TextDecoder();
    if (!out.success) throw new Error(text.decode(out.stderr));
    return text.decode(out.stdout).trim();
  };
  try {
    const repo = file("repo");
    await Deno.mkdir(repo);
    await Deno.writeTextFile(`${repo}/a.txt`, "a\n");
    await git(repo, "init", "-qb", "main");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "one");
    const sha = await git(repo, "rev-parse", "HEAD");
    await Deno.writeTextFile(file("calls"), "");
    await Deno.writeTextFile(file("sims"), "");
    await Deno.writeTextFile(file("runtimes.json"), JSON.stringify(runtimes));
    await Deno.writeTextFile(file("tests.json"), JSON.stringify(passing));
    await Deno.writeTextFile(file("on-xcodebuild"), "");
    await Deno.writeTextFile(file("on-export"), "");
    await Deno.writeTextFile(
      file("on-swift"),
      'echo "	 Executed 2 tests, with 0 failures (0 unexpected)"',
    );
    if (Deno.build.os !== "darwin") {
      bin.cp = await script("cp", 'shift; exec /bin/cp -R "$@"');
    }
    bin.xcodeSelect = await script(
      "xcode-select",
      "echo /Applications/Xcode.app/Contents/Developer",
    );
    bin.swift = await script("swift", '. "$D/on-swift"');
    bin.xcodebuild = await script(
      "xcodebuild",
      `action=$1
[ "$action" = -version ] && { echo "Xcode 26.6"; echo "Build version 1A1"; exit; }
. "$D/on-xcodebuild"`,
    );
    bin.xcrun = await script(
      "xcrun",
      `case "$1 $2 $3" in
"simctl list runtimes") cat "$D/runtimes.json" ;;
"simctl list devices")
  printf '{"devices":{"r":['; sep=
  while IFS=' ' read -r udid name; do
    printf '%s{"name":"%s","udid":"%s"}' "$sep" "$name" "$udid"; sep=,
  done < "$D/sims"
  printf ']}}' ;;
"simctl create "*) echo "${UDID} $3" >> "$D/sims"; echo "${UDID}" ;;
"simctl delete "*) grep -v "^$3 " "$D/sims" > "$D/sims.new"; mv "$D/sims.new" "$D/sims" ;;
"xcresulttool get test-results")
  case "$4" in
  tests) cat "$D/tests.json" ;;
  summary) [ -f "$D/summary.json" ] && cat "$D/summary.json" || echo '{}' ;;
  esac ;;
"xcresulttool export attachments")
  # As the real one does, it writes into the bundle it reads.
  B=$5; if [ -d "$B" ]; then echo db > "$B/database.sqlite3" || exit 64; fi
  . "$D/on-export"
  while [ "$1" != --output-path ]; do shift; done
  for A in "$B/attachments" "$D/attachments"; do
    [ -d "$A" ] && { cp "$A"/* "$2/"; break; }
  done; true ;;
*) echo "unexpected: $*" >&2; exit 64 ;;
esac`,
    );
    const root = file("root");
    await f({
      dir,
      root,
      lockDir: file("locks"),
      sha,
      calls: async () =>
        (await Deno.readTextFile(file("calls"))).trim().split("\n"),
      simulators: async () =>
        (await Deno.readTextFile(file("sims"))).trim().split("\n")
          .filter(Boolean).map((l) => l.split(" ")[1]),
      addSimulator: (name) =>
        Deno.writeTextFile(
          file("sims"),
          `${crypto.randomUUID().toUpperCase()} ${name}\n`,
          { append: true },
        ),
      setTests: (tree) =>
        Deno.writeTextFile(file("tests.json"), JSON.stringify(tree)),
      onXcodebuild: (s) => Deno.writeTextFile(file("on-xcodebuild"), s),
      onSwift: (s) => Deno.writeTextFile(file("on-swift"), s),
      onExport: (s) => Deno.writeTextFile(file("on-export"), s),
      checkout: async (project, runId) => {
        const to = `${root}/${project}/runs/${runId}`;
        await Deno.mkdir(to, { recursive: true });
        await git(dir, "clone", "-q", repo, `${to}/src`);
        return `${to}/src`;
      },
      git,
    });
  } finally {
    Object.assign(bin, saved);
    [grace.ms, poll.ms] = ms;
    await Deno.remove(dir, { recursive: true });
  }
}
