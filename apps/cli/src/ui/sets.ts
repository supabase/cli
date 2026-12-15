import { TerminalTheme } from "@supabase/ui-terminal";

import { glyphs as heavyGlyphs, spinnerFrames as dotFrames } from "./glyphs.ts";
import type { Glyph } from "./glyphs.ts";
import { supabaseTheme } from "./theme.ts";

/**
 * Swappable parts of the terminal look. Each part has named sets so they can be compared side by
 * side and the best one kept; the first name in each list is the default.
 */
export const GLYPH_SETS = ["light", "heavy"] as const;
export const COLOR_SETS = ["terminal", "brand"] as const;
export const SPINNER_SETS = ["circle", "dots"] as const;
export const PICKER_SETS = ["search", "radio"] as const;

export type GlyphSetName = (typeof GLYPH_SETS)[number];
export type ColorSetName = (typeof COLOR_SETS)[number];
export type SpinnerSetName = (typeof SPINNER_SETS)[number];
export type PickerSetName = (typeof PICKER_SETS)[number];

/** The symbols every block draws, by role. */
export interface GlyphSet {
  readonly success: Glyph;
  readonly warning: Glyph;
  readonly error: Glyph;
  readonly prompt: Glyph;
  readonly context: Glyph;
  /** Marks a production or preview target. */
  readonly environment: Glyph;
  /** Precedes a status label such as `Healthy`. */
  readonly status: Glyph;
  readonly pointer: Glyph;
  readonly radioOn: Glyph;
  readonly radioOff: Glyph;
}

export const glyphSets: Readonly<Record<GlyphSetName, GlyphSet>> = {
  light: {
    success: { unicode: "✓", ascii: "+" },
    warning: { unicode: "!", ascii: "!" },
    error: { unicode: "✗", ascii: "x" },
    prompt: { unicode: "?", ascii: "?" },
    context: { unicode: "➜", ascii: ">" },
    environment: { unicode: "▲", ascii: "^" },
    status: { unicode: "●", ascii: "*" },
    pointer: { unicode: "▸", ascii: ">" },
    radioOn: { unicode: "●", ascii: ">" },
    radioOff: { unicode: "○", ascii: " " },
  },
  heavy: {
    success: heavyGlyphs.tick,
    warning: heavyGlyphs.warning,
    error: heavyGlyphs.cross,
    prompt: heavyGlyphs.stepActive,
    context: heavyGlyphs.stepSubmitted,
    environment: { unicode: "◆", ascii: "^" },
    status: heavyGlyphs.bullet,
    pointer: heavyGlyphs.radioOn,
    radioOn: heavyGlyphs.radioOn,
    radioOff: heavyGlyphs.radioOff,
  },
};

/** `terminal` follows the user's own 16-color palette; `brand` uses fixed Supabase colors. */
export const colorSets: Readonly<Record<ColorSetName, TerminalTheme.ThemeSpec>> = {
  terminal: TerminalTheme.defaultTheme,
  brand: supabaseTheme,
};

/** Spinner frames, drawn in turn while work runs. */
export const spinnerSets: Readonly<Record<SpinnerSetName, ReadonlyArray<Glyph>>> = {
  circle: ["◒", "◐", "◓", "◑"].map((frame) => ({ unicode: frame, ascii: "*" })),
  dots: dotFrames,
};

/** The parts chosen for this run. */
export interface UiSets {
  readonly glyphs: GlyphSetName;
  readonly colors: ColorSetName;
  readonly spinner: SpinnerSetName;
  readonly picker: PickerSetName;
}

export const defaultSets: UiSets = {
  glyphs: GLYPH_SETS[0],
  colors: COLOR_SETS[0],
  spinner: SPINNER_SETS[0],
  picker: PICKER_SETS[0],
};
