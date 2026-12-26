/**
 * Reading what the tests did: from an Xcode result bundle, and from
 * `swift test`'s output.
 *
 * @module
 */

export type TestRow = {
  target: string;
  suites: string[];
  name: string;
  result: string;
};

type Node = {
  name?: string;
  nodeType?: string;
  result?: string;
  children?: Node[];
};

/** Every test case in xcresulttool's tree, with its target and suites. */
export function testRows(tree: { testNodes?: Node[] }): TestRow[] {
  const rows: TestRow[] = [];
  const walk = (n: Node, target: string, suites: string[]) => {
    const type = n.nodeType ?? "";
    const name = n.name ?? "";
    if (type === "Test Case") {
      rows.push({ target, suites, name, result: n.result ?? "" });
      return;
    }
    if (/bundle/i.test(type)) target = name.replace(/\.xctest$/, "");
    if (type === "Test Suite") suites = [...suites, name];
    for (const c of n.children ?? []) walk(c, target, suites);
  };
  for (const n of tree.testNodes ?? []) walk(n, "", []);
  return rows;
}

const bare = (name: string) => name.replace(/\(.*$/, "");

/** Whether a test that ran is one a filter names. */
export function testMatches(filter: string, t: TestRow): boolean {
  const [target, ...rest] = filter.split("/");
  if (t.target !== target) return false;
  const path = [...t.suites, bare(t.name)];
  return rest.every((part, i) => path[i] === bare(part));
}

export type Counts = { passed: number; failed: number; skipped: number };

export function count(rows: TestRow[]): Counts {
  const n = (r: string[]) => rows.filter((t) => r.includes(t.result)).length;
  return {
    passed: n(["Passed", "Expected Failure"]),
    failed: n(["Failed"]),
    skipped: n(["Skipped"]),
  };
}

/**
 * How many tests `swift test` ran and skipped, line by line. XCTest and Swift
 * Testing each print a total, with the skipped ones in it. XCTest's comes once
 * per suite, the whole run's last, and says how many it skipped; Swift Testing
 * only names each skipped test.
 */
export function swiftTestCounter(): {
  line(s: string): void;
  counts(): { ran: number; skipped: number };
} {
  let xctest = 0, xctestSkipped = 0, testing = 0, testingSkipped = 0;
  return {
    line(s) {
      const x = /^\s*Executed (\d+) tests?, with (?:(\d+) tests? skipped)?/
        .exec(s);
      if (x) {
        xctest = Number(x[1]);
        xctestSkipped = Number(x[2] ?? 0);
      }
      const t = /Test run with (\d+) tests? /.exec(s);
      if (t) testing = Number(t[1]);
      // Not a test that passed and has "skipped" in its name.
      if (/^\s*\S+\s+Test .+ skipped(?:\.|: ".*")$/.test(s.trimEnd())) {
        testingSkipped++;
      }
    },
    counts() {
      const skipped = xctestSkipped + testingSkipped;
      return { ran: xctest + testing - skipped, skipped };
    },
  };
}

/** A data name for a picture: its own name, less what Xcode adds. */
export function pictureName(suggested: string): string {
  return suggested.replace(/\.(png|jpe?g|heic)$/i, "")
    .replace(/_[0-9]+_[0-9A-Fa-f-]{8,}$/, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}
