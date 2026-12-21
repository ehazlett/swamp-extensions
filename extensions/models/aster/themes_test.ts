// The packaged dashboard themes: that the committed files are what the
// converter makes of theme_sources/, that they meet WCAG contrast in both
// modes and swamp's theme.yaml rules, and that the themes method writes them
// into a repo without touching anyone else's theme.
import assert from "node:assert/strict";
import { parse } from "jsr:@std/yaml@1.0.10";
import {
  CONTRAST_RULES,
  convertAll,
  packagedModule,
  readSources,
  SOURCES_DIR,
  SWAMP_TOKENS,
  THEMES_DIR,
} from "./theme_convert.ts";
import { ratio } from "./theme_color.ts";
import { isSealed } from "./theme_seal.ts";
import { PACKAGED_THEMES } from "./themes_packaged.ts";
import { installThemes, MAX_THEMES } from "./themes.ts";
import { missing } from "./settings.ts";

const converted = await convertAll(await readSources());

async function committed(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for await (const e of Deno.readDir(THEMES_DIR)) {
    out.set(
      e.name,
      await Deno.readTextFile(new URL(e.name + "/theme.yaml", THEMES_DIR)),
    );
  }
  return out;
}

Deno.test("the committed themes are what the converter makes of theme_sources/", async () => {
  const files = await committed();
  assert.deepEqual(
    [...files.keys()].sort(),
    converted.map((t) => t.id).sort(),
    "regenerate: deno run --allow-read --allow-write --allow-run extensions/models/aster/theme_convert.ts",
  );
  for (const t of converted) {
    assert.equal(files.get(t.id), t.yaml, t.id + " differs from its source");
  }
  assert.deepEqual(
    PACKAGED_THEMES,
    converted.map((t) => ({ id: t.id, label: t.label, yaml: t.yaml })),
  );
  assert(packagedModule(converted).includes("PACKAGED_THEMES"));
});

Deno.test("2099 and Default come first, then the rest of glyph's builtins", () => {
  assert.deepEqual(
    converted.slice(0, 2).map((t) => t.id),
    ["aster-2099", "aster-default"],
  );
  assert.equal(converted.length, 10);
});

const glyph = Deno.env.get("GLYPH_DIR") ?? "/data/glyph";
const builtin = glyph + "/internal/themes/builtin";
const hasGlyph = (() => {
  try {
    return Deno.statSync(builtin).isDirectory;
  } catch {
    return false;
  }
})();

Deno.test({
  name:
    "theme_sources/ is glyph's builtin themes (when a glyph checkout is here)",
  ignore: !hasGlyph,
  async fn() {
    const ours = await readSources();
    const theirs = await readSources(new URL("file://" + builtin + "/"));
    assert.deepEqual(
      Object.keys(ours).sort(),
      Object.keys(theirs).sort(),
      "refresh: theme_convert.ts --glyph " + glyph,
    );
    for (const f of Object.keys(theirs)) {
      assert.equal(
        await Deno.readTextFile(new URL(f, SOURCES_DIR)),
        await Deno.readTextFile(builtin + "/" + f),
        f + " changed in glyph: refresh",
      );
    }
  },
});

// swamp's theme.yaml rules (src/serve/dashboard_theme.ts, pinned build).
const SWAMP_COLOR =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch)\([0-9a-zA-Z.,%\s/+-]*\)|var\(--[a-z0-9-]+\)|[a-zA-Z]+)$/;
const SWAMP_KEYS = new Set([
  "bg",
  "surface",
  "surface-hover",
  "surface-inset",
  "sidebar-bg",
  "sidebar-text",
  "sidebar-text-active",
  "sidebar-hover",
  "sidebar-active",
  "sidebar-accent",
  "sidebar-text-muted",
  "text-1",
  "text-2",
  "text-3",
  "border",
  "border-subtle",
  "border-strong",
  "accent",
  "accent-hover",
  "accent-subtle",
  "on-accent",
  "success",
  "success-bg",
  "warning",
  "warning-bg",
  "danger",
  "danger-bg",
  "info",
  "info-bg",
  "running",
  "running-bg",
  "skel-shine",
  "cancelled",
  "cancelled-bg",
  "tile-idle",
  "chart-bar-1",
  "chart-bar-2",
  "chart-bar-3",
  "chart-bar-4",
  "chart-bar-5",
  "chart-grid",
  "chart-label",
]);

type ThemeFile = {
  label: string;
  colors: { light: Record<string, string>; dark: Record<string, string> };
};

for (const t of PACKAGED_THEMES) {
  const file = parse(t.yaml) as ThemeFile;

  Deno.test(`${t.id}: swamp would load it, and it sets no default or lock`, async () => {
    assert.deepEqual(Object.keys(file).sort(), ["colors", "label"]);
    assert(file.label.length >= 1 && file.label.length <= 40);
    assert.equal(file.label, t.label);
    assert(/^[a-z0-9][a-z0-9-]{0,39}$/.test(t.id));
    assert(new TextEncoder().encode(t.yaml).length < 64 * 1024);
    for (const mode of ["light", "dark"] as const) {
      assert.deepEqual(Object.keys(file.colors[mode]), [...SWAMP_TOKENS]);
      for (const [k, v] of Object.entries(file.colors[mode])) {
        assert(SWAMP_KEYS.has(k), k);
        assert(SWAMP_COLOR.test(v) && v.length <= 120, `${k}: ${v}`);
      }
    }
    assert(await isSealed(t.yaml));
    assert(!(await isSealed(t.yaml.replace("label:", "label: x"))));
  });

  for (const mode of ["light", "dark"] as const) {
    Deno.test(`${t.id} ${mode}: WCAG contrast (4.5:1 text, 3:1 chart bars)`, () => {
      const p = file.colors[mode];
      const short: string[] = [];
      for (const rule of CONTRAST_RULES) {
        for (const bg of rule.bgs) {
          const r = ratio(p[rule.fg], p[bg]);
          if (r < rule.min) {
            short.push(`${rule.fg} on ${bg}: ${r.toFixed(2)} < ${rule.min}`);
          }
        }
      }
      assert.deepEqual(short, []);
    });
  }
}

Deno.test("the rules cover text tiers, on-accent, status, sidebar and charts", () => {
  const pairs = CONTRAST_RULES.flatMap((r) =>
    r.bgs.map((b) => `${r.fg}/${b}/${r.min}`)
  );
  for (
    const want of [
      "text-1/bg/4.5",
      "text-2/surface/4.5",
      "text-3/bg/4.5",
      "text-3/surface/4.5",
      "on-accent/accent/4.5",
      "success/success-bg/4.5",
      "danger/surface/4.5",
      "cancelled/cancelled-bg/4.5",
      "running/running-bg/4.5",
      "info/info-bg/4.5",
      "warning/warning-bg/4.5",
      "chart-bar-1/surface/3",
      "chart-bar-2/surface/3",
      "chart-bar-4/surface/3",
      "chart-bar-5/surface/3",
      "chart-label/surface/4.5",
    ]
  ) assert(pairs.includes(want), want);
});

Deno.test("a theme glyph changed for contrast says why in its file", () => {
  const t2099 = converted.find((t) => t.id === "aster-2099")!;
  assert(t2099.notes.length > 0);
  for (const n of t2099.notes) {
    assert.match(n, /^(light|dark) [a-z0-9-]+ #[0-9a-f]{6} → #[0-9a-f]{6}: /);
    assert(t2099.yaml.includes("#   " + n + "\n"));
  }
  const dracula = converted.find((t) => t.id === "aster-dracula")!;
  assert.match(dracula.yaml, /has only a dark variant/);
  assert.deepEqual(dracula.light, dracula.dark);
});

// --- the themes method ---

async function repo() {
  return await Deno.makeTempDir({ prefix: "aster-themes-" });
}
const ids = PACKAGED_THEMES.map((t) => t.id);

Deno.test("a fresh repo gets every theme, and a second run changes nothing", async () => {
  const dir = await repo();
  try {
    const first = await installThemes(dir);
    assert.deepEqual(
      first.items.map((i) => i.action),
      ids.map(() => "installed"),
    );
    for (const t of PACKAGED_THEMES) {
      const text = await Deno.readTextFile(
        `${dir}/dashboard-themes/${t.id}/theme.yaml`,
      );
      assert.equal(text, t.yaml);
      assert.doesNotMatch(text, /^(default|locked):/m);
    }
    const leftovers = [...Deno.readDirSync(dir + "/dashboard-themes")]
      .map((e) => e.name).filter((n) => !ids.includes(n));
    assert.deepEqual(leftovers, []);
    const second = await installThemes(dir);
    assert.deepEqual(
      second.items.map((i) => i.action),
      ids.map(() => "current"),
    );
    assert.deepEqual(
      missing(null, null, second).items.filter((i) =>
        i.what.startsWith("Theme")
      ),
      [],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an older Aster theme is updated; an edited one or someone else's is kept", async () => {
  const dir = await repo();
  try {
    const root = dir + "/dashboard-themes";
    const [a, b, c, d] = PACKAGED_THEMES;
    const { seal } = await import("./theme_seal.ts");
    // a: an older Aster file, unchanged since Aster wrote it.
    await Deno.mkdir(`${root}/${a.id}`, { recursive: true });
    const older = await seal('# @ehazlett/aster older\nlabel: "old"\n');
    await Deno.writeTextFile(`${root}/${a.id}/theme.yaml`, older);
    await Deno.writeTextFile(`${root}/${a.id}/theme.css`, "/* theirs */");
    // b: an Aster file someone edited.
    await Deno.mkdir(`${root}/${b.id}`);
    const edited = b.yaml.replace(/label: .*/, 'label: "Mine"');
    await Deno.writeTextFile(`${root}/${b.id}/theme.yaml`, edited);
    // c: someone's own theme under that id.
    await Deno.mkdir(`${root}/${c.id}`);
    await Deno.writeTextFile(
      `${root}/${c.id}/theme.yaml`,
      "label: Theirs\ndefault: true\n",
    );
    // d: a folder with no theme.yaml.
    await Deno.mkdir(`${root}/${d.id}`);

    const got = await installThemes(dir);
    const action = (id: string) => got.items.find((i) => i.id === id)!.action;
    assert.equal(action(a.id), "updated");
    assert.equal(await Deno.readTextFile(`${root}/${a.id}/theme.yaml`), a.yaml);
    assert.equal(
      await Deno.readTextFile(`${root}/${a.id}/theme.css`),
      "/* theirs */",
    );
    assert.equal(action(b.id), "kept");
    assert.equal(await Deno.readTextFile(`${root}/${b.id}/theme.yaml`), edited);
    assert.equal(action(c.id), "kept");
    assert.equal(
      await Deno.readTextFile(`${root}/${c.id}/theme.yaml`),
      "label: Theirs\ndefault: true\n",
    );
    assert.equal(action(d.id), "kept");
    assert.deepEqual([...Deno.readDirSync(`${root}/${d.id}`)], []);
    const report = missing(null, null, got).items.filter((i) =>
      i.what.startsWith("Theme")
    );
    assert.equal(report.length, 3);
    assert(report.every((i) => i.how.startsWith("Optional:")));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("no theme pushes the repo past swamp's 12, the old single folder counted", async () => {
  const dir = await repo();
  try {
    await Deno.mkdir(dir + "/dashboard-theme");
    for (const n of ["acme", "zeta", "night"]) {
      await Deno.mkdir(`${dir}/dashboard-themes/${n}`, { recursive: true });
    }
    const got = await installThemes(dir);
    const installed = got.items.filter((i) => i.action === "installed");
    assert.equal(installed.length, MAX_THEMES - 4);
    assert.deepEqual(installed.map((i) => i.id), ids.slice(0, MAX_THEMES - 4));
    assert(
      got.items.slice(MAX_THEMES - 4).every((i) => i.action === "skipped"),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a dashboard-themes that is a link is left alone", async () => {
  const dir = await repo();
  try {
    await Deno.mkdir(dir + "/elsewhere");
    await Deno.symlink(dir + "/elsewhere", dir + "/dashboard-themes");
    const got = await installThemes(dir);
    assert(got.items.every((i) => i.action === "skipped"));
    assert.deepEqual([...Deno.readDirSync(dir + "/elsewhere")], []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the report asks for the themes when the method never ran", () => {
  assert(
    missing(null, null, null).items.some((i) =>
      i.what === "No dashboard themes written yet"
    ),
  );
  assert(
    !missing(null, null).items.some((i) => i.what.includes("themes")),
  );
});

Deno.test("the setup behavior's themes method writes the themes and records them", async () => {
  const { model } = await import("./setup.ts");
  const dir = await repo();
  try {
    const written: { spec: string; data: unknown }[] = [];
    const result = await model.methods.themes.execute({}, {
      repoDir: dir,
      definition: { name: "aster-setup" },
      logger: { info() {} },
      writeResource(spec: string, _name: string, data: unknown) {
        written.push({ spec, data });
        return Promise.resolve({ name: spec });
      },
      readModelData: () => Promise.resolve([]),
    });
    assert.equal(result.dataHandles.length, 1);
    assert.equal(written[0].spec, "themes");
    const record = written[0].data as { items: { action: string }[] };
    assert(record.items.every((i) => i.action === "installed"));
    assert.equal(record.items.length, PACKAGED_THEMES.length);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
