/**
 * glyph's theme JSON to swamp's `dashboard-themes/<id>/theme.yaml`.
 *
 * A glyph theme names a few colours per variant (dark, light, or both) and
 * glyph works out the rest (internal/themes/themes.go, `complete`); that step
 * is ported here so a theme converts to the colours glyph shows. The completed
 * variant is then mapped onto swamp's colour tokens, and any token that falls
 * short of WCAG contrast (4.5:1 text, 3:1 chart bars) is moved toward a colour
 * that reads, with a note in the theme file saying what changed and why.
 *
 * Nothing at runtime reads glyph. This module only regenerates the committed
 * files from the copy of glyph's JSON in `theme_sources/`:
 *
 *     deno run --allow-read --allow-write --allow-run \
 *       extensions/models/aster/theme_convert.ts [--glyph /data/glyph]
 *
 * `--glyph` first copies `internal/themes/builtin/*.json` from a glyph
 * checkout into `theme_sources/`. themes_test.ts checks that the committed
 * themes are what this makes of `theme_sources/`, and, when a glyph checkout
 * is at hand, that `theme_sources/` matches it.
 */
import { seal } from "./theme_seal.ts";
import {
  BLACK,
  contrast,
  hex,
  legible,
  luminance,
  mix,
  parseHex,
  ratio,
  readableOn,
  type Rgb,
  WHITE,
} from "./theme_color.ts";

/** One glyph variant as its JSON gives it. */
export interface GlyphVariant {
  name?: string;
  ui: Record<string, string>;
  hues?: string[];
  term?: Record<string, string>;
}

/** One glyph theme file. */
export interface GlyphTheme {
  id?: string;
  name: string;
  dark?: GlyphVariant;
  light?: GlyphVariant;
}

/** A completed variant: every ui key, eight hues, the sixteen ANSI colours. */
export interface Completed {
  ui: Record<string, string>;
  hues: string[];
  term: Record<string, string>;
}

const UI_KEYS = [
  "surface-0",
  "surface-1",
  "surface-2",
  "surface-3",
  "line",
  "line-strong",
  "fg",
  "fg-dim",
  "fg-faint",
  "accent-base",
  "primary",
  "primary-hover",
  "danger-base",
  "green-base",
  "amber-base",
  "error",
  "success",
  "warning",
  "brand-highlight",
  "brand-mark",
  "brand-mid",
  "brand-deep",
  "series-read",
  "series-write",
  "series-put",
  "series-get",
];
const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];
const TERM_KEYS = [
  "background",
  "foreground",
  "cursor",
  "cursorAccent",
  "selection",
  ...ANSI,
];

// glyph's minimum contrasts against surface-0.
const MIN_TEXT = 4.5, MIN_DIM = 4.5, MIN_FAINT = 4.0, MIN_MARK = 3.0;

/**
 * glyph's `complete` for one variant: base is the default theme's completed
 * variant of the same kind (undefined for the default itself).
 */
export function complete(
  v: GlyphVariant,
  dark: boolean,
  base?: Completed,
): Completed {
  const ui: Record<string, string> = {};
  const term: Record<string, string> = {};
  for (
    const [input, out, keys, what] of [
      [v.ui, ui, UI_KEYS, "ui"],
      [v.term ?? {}, term, TERM_KEYS, "term"],
    ] as const
  ) {
    for (const [k, raw] of Object.entries(input)) {
      if (!keys.includes(k)) throw new Error(`${what} has no colour ${k}`);
      const c = raw.trim().toLowerCase();
      parseHex(c);
      out[k] = c;
    }
  }
  const given = v.hues ?? [];
  if (given.length !== 0 && given.length !== 8) {
    throw new Error("give 8 hues, or none");
  }
  const hues = given.map((c) => {
    const h = c.trim().toLowerCase();
    parseHex(h);
    return h;
  });
  for (const k of ["surface-0", "fg", "primary"]) {
    if (!ui[k]) throw new Error(`ui needs ${k}`);
  }
  for (const k of ANSI) {
    if (term[k]) continue;
    if (!base) throw new Error(`term needs ${k}`);
    term[k] = base.term[k];
  }
  const bg = parseHex(ui["surface-0"]), fg = parseHex(ui["fg"]);
  if (contrast(fg, bg) < MIN_TEXT) {
    throw new Error(`fg ${ui["fg"]} on surface-0 needs ${MIN_TEXT}:1`);
  }
  const get = (k: string) => parseHex(ui[k]);
  const def = (k: string, c: Rgb) => {
    if (!ui[k]) ui[k] = hex(c);
  };
  const readable = (k: string, min: number) => {
    const { color, ok } = legible(get(k), bg, fg, min);
    if (ok) ui[k] = hex(color);
  };
  const steps = dark
    ? [0.04, 0.07, 0.10, 0.13, 0.21]
    : [0.035, 0.08, 0.13, 0.18, 0.31];
  ["surface-1", "surface-2", "surface-3", "line", "line-strong"].forEach(
    (k, i) => def(k, mix(bg, fg, steps[i])),
  );
  def("fg-dim", mix(fg, bg, 0.15));
  def("fg-faint", mix(fg, bg, 0.42));
  readable("fg-dim", MIN_DIM);
  readable("fg-faint", MIN_FAINT);
  readable("primary", MIN_MARK);
  def("accent-base", get("primary"));
  def("primary-hover", mix(get("primary"), fg, 0.3));
  def("danger-base", parseHex(term["red"]));
  def("green-base", parseHex(term["green"]));
  def("amber-base", parseHex(term["yellow"]));
  def("error", get("danger-base"));
  def("success", get("green-base"));
  def("warning", get("amber-base"));
  for (const k of ["error", "success", "warning"]) readable(k, MIN_MARK);
  def("brand-highlight", mix(get("primary"), fg, 0.7));
  def("brand-mark", mix(get("primary"), fg, 0.3));
  def("brand-mid", get("accent-base"));
  def("brand-deep", mix(get("primary"), bg, 0.35));
  if (hues.length === 0) {
    const t = (n: string) =>
      parseHex(term[dark ? "bright" + n[0].toUpperCase() + n.slice(1) : n]);
    for (
      const c of [
        t("blue"),
        t("magenta"),
        t("cyan"),
        mix(t("red"), t("yellow"), 0.5),
        mix(t("red"), t("magenta"), 0.5),
        t("green"),
        mix(t("blue"), t("magenta"), 0.5),
        t("yellow"),
      ]
    ) hues.push(hex(c));
  }
  const side = get("surface-1");
  hues.forEach((h, i) => {
    const { color, ok } = legible(parseHex(h), side, fg, MIN_MARK);
    if (ok) hues[i] = hex(color);
  });
  def("series-read", get("primary"));
  def("series-write", parseHex(hues[3]));
  def("series-put", parseHex(hues[2]));
  def("series-get", parseHex(hues[1]));
  return { ui, hues, term };
}

/** swamp's colour tokens, in the order a theme file lists them. */
export const SWAMP_TOKENS = [
  "bg",
  "surface",
  "surface-hover",
  "surface-inset",
  "border",
  "border-subtle",
  "border-strong",
  "text-1",
  "text-2",
  "text-3",
  "accent",
  "accent-hover",
  "accent-subtle",
  "on-accent",
  "sidebar-bg",
  "sidebar-text",
  "sidebar-text-active",
  "sidebar-text-muted",
  "sidebar-hover",
  "sidebar-active",
  "sidebar-accent",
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
  "cancelled",
  "cancelled-bg",
  "tile-idle",
  "chart-bar-1",
  "chart-bar-2",
  "chart-bar-4",
  "chart-bar-5",
  "chart-grid",
  "chart-label",
  "skel-shine",
] as const;
export type Palette = Record<(typeof SWAMP_TOKENS)[number], string>;

export const TEXT_MIN = 4.5;
export const NON_TEXT_MIN = 3;

/** One contrast rule: fg read against each of bgs at min. */
export interface ContrastRule {
  fg: keyof Palette;
  bgs: (keyof Palette)[];
  min: number;
}

const STATUS = [
  "success",
  "warning",
  "danger",
  "info",
  "running",
  "cancelled",
] as const;

/**
 * The pairs every converted theme meets, in each mode. The converter fixes
 * them in this order and the tests check them all.
 */
export const CONTRAST_RULES: ContrastRule[] = [
  ...(["text-1", "text-2", "text-3"] as const).map((fg) => ({
    fg,
    bgs: ["bg", "surface"] as (keyof Palette)[],
    min: TEXT_MIN,
  })),
  { fg: "on-accent", bgs: ["accent"], min: TEXT_MIN },
  ...STATUS.map((s) => ({
    fg: s,
    bgs: [`${s}-bg`, "surface"] as (keyof Palette)[],
    min: TEXT_MIN,
  })),
  ...(["sidebar-text", "sidebar-text-active", "sidebar-text-muted"] as const)
    .map((fg) => ({
      fg,
      bgs: ["sidebar-bg"] as (keyof Palette)[],
      min: TEXT_MIN,
    })),
  ...(["chart-bar-1", "chart-bar-2", "chart-bar-4", "chart-bar-5"] as const)
    .map((fg) => ({
      fg,
      bgs: ["surface"] as (keyof Palette)[],
      min: NON_TEXT_MIN,
    })),
  { fg: "chart-label", bgs: ["surface"], min: TEXT_MIN },
];

const TEXT_TIERS = [
  "text-2",
  "text-3",
  "sidebar-text",
  "sidebar-text-muted",
  "chart-label",
];

/**
 * A completed glyph variant on swamp's tokens. glyph shows tints (its
 * `*-dim` colours) as the base colour at 14% (dark) or 12% (light) over the
 * page; the `-bg` tokens are those tints, made opaque.
 */
export function toSwamp(v: Completed, dark: boolean): Palette {
  const u = v.ui;
  const wash = dark ? 0.14 : 0.12;
  const over = (under: string, c: string) =>
    hex(mix(parseHex(under), parseHex(c), wash));
  const tint = (c: string) => over(u["surface-0"], c);
  const running = v.hues[1];
  return {
    "bg": u["surface-0"],
    "surface": u["surface-1"],
    "surface-hover": u["surface-3"],
    "surface-inset": u["surface-2"],
    "border": u["line"],
    "border-subtle": hex(
      mix(parseHex(u["line"]), parseHex(u["surface-0"]), 0.5),
    ),
    "border-strong": u["line-strong"],
    "text-1": u["fg"],
    "text-2": u["fg-dim"],
    "text-3": u["fg-faint"],
    "accent": u["primary"],
    "accent-hover": u["primary-hover"],
    "accent-subtle": tint(u["accent-base"]),
    // glyph's text on a primary fill is the page colour.
    "on-accent": u["surface-0"],
    "sidebar-bg": u["surface-1"],
    "sidebar-text": u["fg-dim"],
    "sidebar-text-active": u["fg"],
    "sidebar-text-muted": u["fg-faint"],
    "sidebar-hover": u["surface-2"],
    "sidebar-active": over(u["surface-1"], u["accent-base"]),
    "sidebar-accent": u["primary"],
    "success": u["success"],
    "success-bg": tint(u["green-base"]),
    "warning": u["warning"],
    "warning-bg": tint(u["amber-base"]),
    "danger": u["error"],
    "danger-bg": tint(u["danger-base"]),
    "info": u["accent-base"],
    "info-bg": tint(u["accent-base"]),
    // glyph's second tile hue (its purple), as swamp's running is.
    "running": running,
    "running-bg": tint(running),
    "cancelled": u["fg-faint"],
    "cancelled-bg": tint(u["fg-faint"]),
    "tile-idle": u["line-strong"],
    "chart-bar-1": u["success"],
    "chart-bar-2": u["error"],
    "chart-bar-4": running,
    "chart-bar-5": u["fg-faint"],
    "chart-grid": u["line"],
    "chart-label": u["fg-faint"],
    "skel-shine": luminance(parseHex(u["surface-0"])) < 0.4
      ? "#ffffff0d"
      : "#ffffffa6",
  };
}

/**
 * Meet every contrast rule: a token that falls short moves toward the text
 * colour, then toward white or black, just far enough. Returns the fixed
 * palette and a note per change.
 */
export function meetContrast(
  p: Palette,
  dark: boolean,
): { palette: Palette; notes: string[] } {
  const out = { ...p };
  const notes: string[] = [];
  const extremes = dark ? [hex(WHITE), hex(BLACK)] : [hex(BLACK), hex(WHITE)];
  // Text tiers go toward the text colour, as glyph's own fixes do; status,
  // chart and on-accent colours toward white or black, which keeps their hue.
  const textual = new Set<string>(TEXT_TIERS);
  for (const rule of CONTRAST_RULES) {
    const toward = textual.has(rule.fg)
      ? [out["text-1"], ...extremes]
      : extremes;
    const from = out[rule.fg];
    const bgs = rule.bgs.map((b) => out[b]);
    const short = rule.bgs.filter((_, i) => ratio(from, bgs[i]) < rule.min);
    if (short.length === 0) continue;
    const to = readableOn(from, bgs, rule.min, toward);
    if (to === null) {
      throw new Error(`${rule.fg} ${from} cannot reach ${rule.min}:1`);
    }
    const worst = Math.min(...short.map((b) => ratio(from, out[b])));
    notes.push(
      `${rule.fg} ${from} → ${to}: ${floor1(worst)}:1 on ${
        short.join(" and ")
      }, needs ${rule.min}:1`,
    );
    out[rule.fg] = to;
  }
  return { palette: out, notes };
}

const floor1 = (n: number) => (Math.floor(n * 10) / 10).toFixed(1);

/** One converted theme. */
export interface Converted {
  /** The folder under dashboard-themes/. */
  id: string;
  label: string;
  /** The glyph file it came from. */
  source: string;
  light: Palette;
  dark: Palette;
  notes: string[];
  yaml: string;
}

/** swamp folder ids: glyph's, under Aster's own prefix. */
export const themeId = (glyphId: string) => "aster-" + glyphId;

/** The picker's label: glyph's name; its Default is Aster's. */
const labelOf = (t: GlyphTheme, glyphId: string) =>
  glyphId === "default" ? "Aster Default" : t.name;

function render(
  c: Omit<Converted, "yaml">,
  only: "dark" | "light" | null,
  name: string,
): string {
  const lines = [
    `# @ehazlett/aster dashboard theme, converted from glyph's ${name}`,
    `# (internal/themes/builtin/${c.source}) by`,
    "# extensions/models/aster/theme_convert.ts. aster-setup's themes method",
    "# keeps it current while it is unchanged and leaves it alone once edited.",
    "# To change it, copy the folder to a new id and edit the copy.",
  ];
  if (only) {
    lines.push(
      "#",
      `# glyph's ${name} has only a ${only} variant, and glyph shows it in both`,
      "# modes: so do both modes here.",
    );
  }
  if (c.notes.length > 0) {
    lines.push(
      "#",
      "# Changed from glyph to meet WCAG contrast (4.5:1 for text, 3:1 for",
      "# chart bars), each moved just far enough: text toward the text colour,",
      "# status, chart and on-accent colours toward white or black:",
      ...c.notes.map((n) => "#   " + n),
    );
  }
  lines.push(`label: ${JSON.stringify(c.label)}`, "colors:");
  for (const mode of ["light", "dark"] as const) {
    lines.push(`  ${mode}:`);
    for (const k of SWAMP_TOKENS) lines.push(`    ${k}: "${c[mode][k]}"`);
  }
  return lines.join("\n") + "\n";
}

/** One glyph theme file to its swamp theme. base: the default's, completed. */
export async function convert(
  t: GlyphTheme,
  file: string,
  base?: { dark?: Completed; light?: Completed },
): Promise<Converted> {
  const glyphId = file.replace(/\.json$/, "");
  const modes: { dark?: Palette; light?: Palette } = {};
  const notes: string[] = [];
  for (const kind of ["light", "dark"] as const) {
    const v = t[kind];
    if (!v) continue;
    const dark = kind === "dark";
    const done = complete(v, dark, base?.[kind]);
    const fixed = meetContrast(toSwamp(done, dark), dark);
    modes[kind] = fixed.palette;
    notes.push(...fixed.notes.map((n) => kind + " " + n));
  }
  if (!modes.dark && !modes.light) throw new Error(file + ": no variant");
  const only = !modes.light ? "dark" : !modes.dark ? "light" : null;
  const c = {
    id: themeId(glyphId),
    label: labelOf(t, glyphId),
    source: file,
    light: (modes.light ?? modes.dark)!,
    dark: (modes.dark ?? modes.light)!,
    notes,
  };
  return { ...c, yaml: await seal(render(c, only, t.name)) };
}

/** The order themes are converted and installed in: 2099 and Default first. */
export const FIRST = ["2099.json", "default.json"];

/** Every glyph theme file, by file name, to swamp themes in install order. */
export async function convertAll(
  files: Record<string, GlyphTheme>,
): Promise<Converted[]> {
  const def = files["default.json"];
  if (!def) throw new Error("default.json is the base of the others");
  const base = {
    dark: def.dark ? complete(def.dark, true) : undefined,
    light: def.light ? complete(def.light, false) : undefined,
  };
  const names = Object.keys(files).sort();
  const order = [
    ...FIRST.filter((f) => names.includes(f)),
    ...names.filter((f) => !FIRST.includes(f)),
  ];
  const out: Converted[] = [];
  for (const f of order) {
    out.push(
      await convert(files[f], f, f === "default.json" ? undefined : base),
    );
  }
  return out;
}

const here = new URL(".", import.meta.url);
export const SOURCES_DIR = new URL("theme_sources/", here);
export const THEMES_DIR = new URL("dashboard-themes/", here);
export const PACKAGED_MODULE = new URL("themes_packaged.ts", here);

/** The copy of glyph's JSON this package converts. */
export async function readSources(
  dir: URL = SOURCES_DIR,
): Promise<Record<string, GlyphTheme>> {
  const out: Record<string, GlyphTheme> = {};
  for await (const e of Deno.readDir(dir)) {
    if (!e.isFile || !e.name.endsWith(".json")) continue;
    out[e.name] = JSON.parse(await Deno.readTextFile(new URL(e.name, dir)));
  }
  return out;
}

/**
 * themes_packaged.ts's text, before deno fmt. Each file is a template
 * literal, so no line of the module is longer than a line of the theme.
 */
export function packagedModule(themes: Converted[]): string {
  const entries = themes.map((t) => {
    if (/[`\\]|\$\{/.test(t.yaml)) {
      throw new Error(t.id + ": a backtick, backslash or ${ in the theme");
    }
    return [
      "  {",
      `    id: ${JSON.stringify(t.id)},`,
      `    label: ${JSON.stringify(t.label)},`,
      "    yaml: `" + t.yaml + "`,",
      "  },",
    ].join("\n");
  });
  return [
    "// Generated by theme_convert.ts from theme_sources/: do not edit.",
    "// The same themes as dashboard-themes/<id>/theme.yaml, for the themes",
    "// method, which cannot read package files at runtime.",
    "",
    "export interface PackagedTheme {",
    "  id: string;",
    "  label: string;",
    "  yaml: string;",
    "}",
    "",
    "export const PACKAGED_THEMES: PackagedTheme[] = [",
    ...entries,
    "];",
    "",
  ].join("\n");
}

async function main(args: string[]) {
  const at = args.indexOf("--glyph");
  if (at >= 0) {
    const builtin = new URL(
      "internal/themes/builtin/",
      "file://" + args[at + 1].replace(/\/?$/, "/"),
    );
    for await (const e of Deno.readDir(SOURCES_DIR)) {
      if (e.name.endsWith(".json")) {
        await Deno.remove(new URL(e.name, SOURCES_DIR));
      }
    }
    for await (const e of Deno.readDir(builtin)) {
      if (e.isFile && e.name.endsWith(".json")) {
        await Deno.copyFile(
          new URL(e.name, builtin),
          new URL(e.name, SOURCES_DIR),
        );
      }
    }
  }
  const themes = await convertAll(await readSources());
  await Deno.remove(THEMES_DIR, { recursive: true }).catch(() => {});
  for (const t of themes) {
    const dir = new URL(t.id + "/", THEMES_DIR);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(new URL("theme.yaml", dir), t.yaml);
    console.log(t.id + ": " + t.notes.length + " contrast changes");
  }
  await Deno.writeTextFile(PACKAGED_MODULE, packagedModule(themes));
  const fmt = await new Deno.Command(Deno.execPath(), {
    args: ["fmt", "--quiet", PACKAGED_MODULE.pathname],
  }).output();
  if (!fmt.success) throw new Error(new TextDecoder().decode(fmt.stderr));
}

if (import.meta.main) await main(Deno.args);
