import { Effect } from "effect";

import { TerminalHost } from "@supabase/ui-terminal";
import type { TerminalTheme } from "@supabase/ui-terminal";

import { pick } from "./glyphs.ts";
import { Output } from "./output.ts";
import type { Block, GlyphCell } from "./output.ts";
import { colorSets, defaultSets, glyphSets, spinnerSets } from "./sets.ts";
import type { GlyphSet, UiSets } from "./sets.ts";

// Chosen once per run in `cli/root.ts`, like the look, before any output is written.
let sets: UiSets = defaultSets;
let printer: TerminalHost.Printer | undefined;
let unicode = true;

/** Sets the parts of the look this run draws with. */
export function setUiSets(chosen: UiSets): void {
  sets = chosen;
}

/** The parts of the look chosen for this run. */
export function uiSets(): UiSets {
  return sets;
}

/** The theme of the chosen colour set. */
export function uiTheme(): TerminalTheme.ThemeSpec {
  return colorSets[sets.colors];
}

/** The chosen glyph set, each glyph as this terminal can show it. */
export function uiGlyph(role: keyof GlyphSet): string {
  return pick(glyphSets[sets.glyphs][role], unicode);
}

/** The chosen spinner's frames, as this terminal can show them. */
export function uiSpinnerFrames(): ReadonlyArray<string> {
  return spinnerSets[sets.spinner].map((frame) => pick(frame, unicode));
}

/**
 * Prepares the printer the next look draws with, under the chosen colour set. Runs once per run;
 * drawing before it finishes returns no text.
 */
export const preparePrinter = Effect.fn("Ui.preparePrinter")(function* () {
  const terminal = yield* TerminalHost.Transport;
  unicode = terminal.capabilities.unicode;
  printer = yield* TerminalHost.printer({ theme: uiTheme() });
}, Effect.provide(TerminalHost.layerProcess));

/** Draws output blocks once with the printer and returns them with a trailing newline. */
export function drawBlocks(blocks: ReadonlyArray<Block>): string {
  if (printer === undefined || blocks.length === 0) return "";
  return `${printer.print(Output, { blocks })}\n`;
}

/** The chosen glyph for `role` in column 0, with its tone. */
export function glyphCell(role: keyof GlyphSet, tone: TerminalTheme.Tone): GlyphCell {
  return { text: uiGlyph(role), tone };
}
