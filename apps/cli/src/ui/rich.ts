import { Schema } from "effect";

import { TerminalTheme } from "@supabase/ui-terminal";

/** A run of text drawn with one tone and weight. */
export const Segment = Schema.Struct({
  text: Schema.String,
  tone: Schema.optionalKey(TerminalTheme.Tone),
  bold: Schema.optionalKey(Schema.Boolean),
  dim: Schema.optionalKey(Schema.Boolean),
});
export type Segment = typeof Segment.Type;

// The colours `command-internal/colors.ts` writes, as the tones the theme draws them with.
const TONE_BY_SGR: Readonly<Record<number, TerminalTheme.Tone>> = {
  31: "danger",
  32: "success",
  33: "warning",
  34: "info",
  35: "highlight",
  36: "accent",
  90: "muted",
};

// oxlint-disable-next-line no-control-regex -- splits text on its SGR sequences
const SGR = /\u001b\[([0-9;]*)m/g;

/**
 * Splits text coloured by `command-internal/colors.ts` into segments with tones, so the theme of
 * the chosen colour set draws every colour. Other escape sequences are dropped by the host.
 */
export function segmentsOf(text: string): ReadonlyArray<Segment> {
  const out: Array<Segment> = [];
  let tone: TerminalTheme.Tone | undefined;
  let bold = false;
  let dim = false;
  let last = 0;
  const push = (chunk: string) => {
    if (chunk === "") return;
    out.push({
      text: chunk,
      ...(tone === undefined ? {} : { tone }),
      ...(bold ? { bold } : {}),
      ...(dim ? { dim } : {}),
    });
  };
  for (const match of text.matchAll(SGR)) {
    push(text.slice(last, match.index));
    last = match.index + match[0].length;
    for (const code of (match[1] === "" ? "0" : (match[1] ?? "0")).split(";").map(Number)) {
      if (code === 0) {
        tone = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) tone = undefined;
      else if (TONE_BY_SGR[code] !== undefined) tone = TONE_BY_SGR[code];
    }
  }
  push(text.slice(last));
  return out;
}
