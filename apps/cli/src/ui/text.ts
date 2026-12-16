import { Schema } from "effect";

import { TerminalTheme } from "@supabase/ui-terminal";

/** A run of text drawn with one tone and weight. */
export const Span = Schema.Struct({
  text: Schema.String,
  tone: Schema.optionalKey(TerminalTheme.Tone),
  bold: Schema.optionalKey(Schema.Boolean),
});
export type Span = typeof Span.Type;

/** Text made of spans, each with its own tone. */
export const Rich = Schema.Array(Span);
export type Rich = typeof Rich.Type;

/** Plain text, or text with toned spans. */
export type Text = string | Rich;

/** Joins plain strings and spans into one piece of rich text. */
export const rich = (...parts: ReadonlyArray<Text | Span>): Rich =>
  parts.flatMap((part): Rich => {
    if (typeof part === "string") return part === "" ? [] : [{ text: part }];
    return "text" in part ? [part] : part;
  });

const toned =
  (tone: TerminalTheme.Tone) =>
  (text: string): Span => ({ text, tone });

export const accent = toned("accent");
export const muted = toned("muted");
export const success = toned("success");
export const warning = toned("warning");
export const danger = toned("danger");
export const highlight = toned("highlight");

/** Bold text, as the name of a row is shown. */
export const strong = (text: string): Span => ({ text, bold: true });

/** The text a reader sees, without tones. */
export const plainOf = (text: Text): string =>
  typeof text === "string" ? text : text.map((span) => span.text).join("");

/** Gives every span of `text` the same tone. */
export const withTone = (text: Text, tone: TerminalTheme.Tone): Rich =>
  rich(text).map((span) => ({ ...span, tone }));

/** Splits rich text into its lines. */
export const linesOf = (text: Text): ReadonlyArray<Rich> => {
  const lines: Array<Array<Span>> = [[]];
  for (const span of rich(text)) {
    span.text.split("\n").forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part !== "") lines.at(-1)?.push({ ...span, text: part });
    });
  }
  return lines;
};
