/**
 * sRGB colours and WCAG contrast, for the theme converter and its tests. The
 * blending and the "move toward a colour until it reads" step are glyph's own
 * (internal/themes/color.go), so a ported theme completes to the same colours.
 */

/** sRGB, each channel 0..1. */
export type Rgb = [number, number, number];

const HEX = /^#[0-9a-f]{6}$/;

export function parseHex(s: string): Rgb {
  if (!HEX.test(s)) throw new Error(`${JSON.stringify(s)}: give #rrggbb`);
  return [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as Rgb;
}

export function hex(c: Rgb): string {
  return "#" +
    c.map((v) =>
      Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(
        2,
        "0",
      )
    ).join("");
}

/** A blend of c and d, t of the way to d. */
export function mix(c: Rgb, d: Rgb, t: number): Rgb {
  return [0, 1, 2].map((i) => c[i] + (d[i] - c[i]) * t) as Rgb;
}

/** The WCAG relative luminance. */
export function luminance(c: Rgb): number {
  const lin = (v: number) =>
    v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

/** The WCAG contrast ratio of c and d, 1..21. */
export function contrast(c: Rgb, d: Rgb): number {
  let a = luminance(c), b = luminance(d);
  if (a < b) [a, b] = [b, a];
  return (a + 0.05) / (b + 0.05);
}

/** Contrast of two #rrggbb colours. */
export function ratio(a: string, b: string): number {
  return contrast(parseHex(a), parseHex(b));
}

/**
 * glyph's `legible`: c moved toward `to` in steps of 0.05 just far enough to
 * read at min against bg; ok says whether it got there.
 */
export function legible(
  c: Rgb,
  bg: Rgb,
  to: Rgb,
  min: number,
): { color: Rgb; ok: boolean } {
  for (let t = 0; t <= 1; t += 0.05) {
    const m = mix(c, to, t);
    if (contrast(m, bg) >= min) return { color: m, ok: true };
  }
  return { color: c, ok: false };
}

export const BLACK: Rgb = [0, 0, 0];
export const WHITE: Rgb = [1, 1, 1];

/**
 * The converter's own step: c moved, in steps of 0.01, toward each of
 * `toward` in turn until its #rrggbb reads at min against every one of bgs.
 * null when none gets there.
 */
export function readableOn(
  c: string,
  bgs: string[],
  min: number,
  toward: string[],
): string | null {
  const passes = (h: string) => bgs.every((b) => ratio(h, b) >= min);
  if (passes(c)) return c;
  for (const to of toward) {
    for (let i = 1; i <= 100; i++) {
      const h = hex(mix(parseHex(c), parseHex(to), i / 100));
      if (passes(h)) return h;
    }
  }
  return null;
}
