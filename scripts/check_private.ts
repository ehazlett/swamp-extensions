/**
 * Refuses private information in what is committed: this repository is public.
 *
 *   deno task check:private            every tracked file
 *   deno task hooks                    run it on each commit from now on
 *
 * Built in: private keys, tokens, and the home directory and git email of
 * whoever runs it. Names of your own (hosts, projects, domains) go in
 * `.git/info/private-names`, which git never commits and all worktrees share:
 * one per line, in any case, matched as a whole word; `re:` starts a regular
 * expression and `#` a comment.
 */
export interface Rule {
  what: string;
  pattern: RegExp;
}
export interface Finding {
  where: string;
  line: number;
  what: string;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** The text on its own, not as a part of a longer word. */
const word = (text: string) =>
  new RegExp("(?<![a-z0-9])" + escaped(text) + "(?![a-z0-9])", "i");

export const secrets: Rule[] = [
  {
    // With a key after it: the header alone is only a name.
    what: "a private key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\r|\\n)*[A-Za-z0-9+/=]{40}/,
  },
  { what: "an AWS key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    what: "a GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50})/,
  },
  { what: "a Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{20}/ },
  {
    what: "a signed token",
    pattern: /\beyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{20}/,
  },
];

/** The rules for whoever runs it. */
export function personal(home?: string, email?: string): Rule[] {
  const rules: Rule[] = [];
  // Not "/root", nor "/" for a user without one.
  if (home && /^\/(Users|home)\/./.test(home)) {
    rules.push({ what: "your home directory", pattern: word(home) });
  }
  if (email && !/[@.]example(\.|$)/.test(email)) {
    rules.push({ what: "your git email", pattern: word(email) });
  }
  return rules;
}

/** The rules of a private-names file. */
export function named(list: string): Rule[] {
  return list.split("\n").map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => ({
      what: "a private name (" + l + ")",
      pattern: l.startsWith("re:") ? new RegExp(l.slice(3), "i") : word(l),
    }));
}

/** Each rule's matches in a text, one per line at most. */
export function find(where: string, text: string, rules: Rule[]): Finding[] {
  const found = new Map<string, Finding>();
  for (const { what, pattern } of rules) {
    const every = new RegExp(pattern.source, pattern.flags + "g");
    for (const match of text.matchAll(every)) {
      const line = text.slice(0, match.index).split("\n").length;
      found.set(line + what, { where, line, what });
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

async function git(...args: string[]) {
  const run = await new Deno.Command("git", { args }).output();
  if (!run.success) {
    throw new Error(
      "git " + args[0] + ": " + new TextDecoder().decode(run.stderr),
    );
  }
  return new TextDecoder().decode(run.stdout);
}

/** What a mode looks at: [name, text]. Text as git has it, not the disk's. */
async function texts(mode: string, file?: string): Promise<[string, string][]> {
  if (mode === "message") {
    const text = await Deno.readTextFile(file!);
    // Git's own lines, and the diff of `commit --verbose`, are not kept.
    const kept = text.split(/^# -+ >8 -+$/m)[0]
      .split("\n").map((l) => l.startsWith("#") ? "" : l).join("\n");
    return [["commit message", kept]];
  }
  const list = mode === "staged"
    ? await git("diff", "--cached", "--name-only", "--diff-filter=d", "-z")
    : await git("ls-files", "-z");
  const names = list.split("\0").filter(Boolean);
  const all: [string, string][] = names.map((name) => ["file name", name]);
  for (let at = 0; at < names.length; at += 16) {
    all.push(
      ...await Promise.all(
        names.slice(at, at + 16).map(async (
          name,
        ): Promise<[string, string]> => [
          name,
          await git("cat-file", "blob", ":" + name),
        ]),
      ),
    );
  }
  return all;
}

if (import.meta.main) {
  const [mode = "all", file] = Deno.args;
  if (!["all", "staged", "message"].includes(mode)) {
    console.error("usage: check_private.ts [all | staged | message <file>]");
    Deno.exit(2);
  }
  const path = (await git("rev-parse", "--git-common-dir")).trim() +
    "/info/private-names";
  const list = await Deno.readTextFile(path).catch((e) => {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    console.error("No " + path + ": looking for keys and tokens only");
    return "";
  });
  const email = await git("config", "user.email").catch(() => "");
  const rules = [
    ...secrets,
    ...personal(Deno.env.get("HOME"), email.trim()),
    ...named(list),
  ];
  const found = (await texts(mode, file)).flatMap(([where, text]) =>
    find(where, text, rules)
  );
  for (const f of found) console.error(`${f.where}:${f.line}: ${f.what}`);
  if (found.length) {
    console.error(
      "\nPrivate information, and this repository is public. Use a generic " +
        "name or a documentation value (example.com, 192.0.2.x).",
    );
    Deno.exit(1);
  }
}
