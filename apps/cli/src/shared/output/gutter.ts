import { stripVTControlCharacters } from "node:util";

import type { TerminalTheme } from "@supabase/ui-terminal";

import type { ColorStream } from "../../command-internal/colors.ts";
import { drawLines, uiGlyph } from "../../ui/active.ts";
import type { Line } from "../../ui/layout.ts";
import { segmentsOf } from "../../ui/rich.ts";
import { glyphSets, spinnerSets } from "../../ui/sets.ts";

/**
 * The terminal layout every unframed command shares: column 0 holds a glyph or a space and
 * content starts at column 2. Every line a person sees goes through this module, so alignment is
 * decided once. See docs/adr/0035-cli-colour-system.md.
 */
export const GUTTER = "  ";

const LABEL_WIDTH = 16;
// A shortened value stays readable at a glance even on a wide terminal.
const TRUNCATED_VALUE_MAX = 48;

/** The column-0 glyph for each kind of status line. */
export type Glyph = "success" | "warning" | "error" | "prompt" | "context" | "none";

const GLYPH_TONE: Readonly<Record<Exclude<Glyph, "none">, TerminalTheme.Tone>> = {
  success: "success",
  warning: "warning",
  error: "danger",
  prompt: "muted",
  context: "success",
};

const glyphCell = (glyph: Glyph): Line["glyph"] =>
  glyph === "none"
    ? { text: " ", tone: "default" }
    : { text: uiGlyph(glyph), tone: GLYPH_TONE[glyph] };

const textLine = (text: string, indent: number): Line =>
  text === "" ? { indent: 0, cells: [] } : { indent, cells: [{ segments: segmentsOf(text) }] };

/** The glyph a status line of `glyph` shows, as plain text, for stream transforms. */
const renderGlyph = (glyph: Glyph, _stream: ColorStream): string =>
  glyph === "none" ? " " : uiGlyph(glyph);

/** Renders a status line: the glyph in column 0, the text and its continuation lines from column 2. */
export function statusLine(
  glyph: Glyph,
  text: string,
  _stream: ColorStream = process.stdout,
): string {
  const [first = "", ...rest] = text.replace(/\n$/, "").split("\n");
  return drawLines([
    { glyph: glyphCell(glyph), indent: 0, cells: [{ segments: segmentsOf(first) }] },
    ...rest.map((line) => textLine(line, GUTTER.length)),
  ]);
}

/** A muted note on its own line, for an empty result such as "No banned IPs". */
export function emptyNote(text: string, _stream: ColorStream = process.stdout): string {
  return `\n${drawLines([{ indent: GUTTER.length, cells: [{ segments: [{ text, tone: "muted" }] }] }])}`;
}

/** A `✓` outcome line with a blank line above it, as a terminal shows a command's result. */
export function outcomeLine(text: string, stream: ColorStream = process.stdout): string {
  return `\n${statusLine("success", text, stream)}`;
}

/** Draws `text` line by line as it is laid out, keeping its own indentation and colours. */
export function drawText(text: string): string {
  if (text === "") return "";
  const lines = text.replace(/\n$/, "").split("\n");
  return drawLines(
    lines.map((line) => {
      const indent = line.length - line.trimStart().length;
      return textLine(line.trimStart(), indent);
    }),
  );
}

/** Indents every non-empty line of `text` to column 2. */
export function block(text: string): string {
  if (text === "") return "";
  return drawLines(
    text
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => textLine(line, GUTTER.length)),
  );
}

/** A label/value row; `middle` shortens a long value with ` … ` in the middle. */
export type DetailRow =
  | readonly [label: string, value: string]
  | readonly [label: string, value: string, truncate: "middle"];

const MIDDLE_ELLIPSIS = " … ";

/** Shortens `text` to `width` columns by replacing its middle with ` … `. */
export function truncateMiddle(text: string, width: number): string {
  if (text.length <= width) return text;
  const keep = width - MIDDLE_ELLIPSIS.length;
  if (keep < 2) return MIDDLE_ELLIPSIS.trim();
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}${MIDDLE_ELLIPSIS}${text.slice(text.length - (keep - head))}`;
}

/** Shortens descriptive `text` to `width` columns, ending with `…`. Never use it for IDs or paths. */
export function truncateEnd(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

// Every set's glyphs and spinner frames, so a line led by any of them stays in column 0.
const GLYPHS = new Set([
  ...Object.values(glyphSets).flatMap((set) => Object.values(set).map((glyph) => glyph.unicode)),
  ...Object.values(spinnerSets).flatMap((frames) => frames.map((frame) => frame.unicode)),
]);

/**
 * Puts every line on the gutter: a line that starts at column 0 without a glyph moves to column 2.
 * Lines that already start with whitespace or a glyph are left alone, and JSON is never touched.
 */
export function indentLines(text: string): string {
  const plain = stripVTControlCharacters(text).trimStart();
  if (plain.startsWith("{") || plain.startsWith("[")) return text;
  return text
    .split("\n")
    .map((line) => {
      const first = stripVTControlCharacters(line).charAt(0);
      return first === "" || first === " " || GLYPHS.has(first) ? line : `${GUTTER}${line}`;
    })
    .join("\n");
}

/** Renders label/value rows: labels from column 2, values from column 18. */
export function detailRows(
  rows: ReadonlyArray<DetailRow>,
  stream: { readonly columns?: number | undefined } = process.stdout,
): string {
  // Labels longer than the standard column push every value in the block further right together.
  const labelWidth = Math.max(LABEL_WIDTH, ...rows.map(([label]) => label.length + 2));
  const valueWidth = Math.min(
    TRUNCATED_VALUE_MAX,
    Math.max(20, (stream.columns ?? 80) - GUTTER.length - LABEL_WIDTH),
  );
  return drawLines(
    rows.map(([label, value, truncate]) => ({
      indent: GUTTER.length,
      cells: [
        { segments: segmentsOf(label), width: labelWidth },
        { segments: segmentsOf(truncate === "middle" ? truncateMiddle(value, valueWidth) : value) },
      ],
    })),
  );
}

/**
 * Renders a next step: the benefit as a line ending in a colon, then the complete command on its
 * own indented line in the `command` colour. Like every block it starts with a blank line.
 */
export function nextStep(
  benefit: string,
  next: string,
  _stream: ColorStream = process.stdout,
): string {
  return `\n${drawLines([
    textLine(`${benefit}:`, GUTTER.length),
    { indent: GUTTER.length * 2, cells: [{ segments: [{ text: next, tone: "accent" }] }] },
  ])}`;
}

/** A failure as people read it: a headline, optional detail, and an optional way to recover. */
export interface ErrorView {
  readonly message: string;
  readonly detail?: string | undefined;
  /** Free-text guidance, shown under the headline after a blank line. */
  readonly suggestion?: string | undefined;
  readonly recovery?: { readonly instruction: string; readonly command: string } | undefined;
}

/**
 * Renders an error: `✗` and the headline in column 0, detail lines from column 2, then after a
 * blank line the suggestion, or a recovery instruction with its command on the next line.
 */
export function errorBlock(view: ErrorView, _stream: ColorStream = process.stderr): string {
  const [headline = "", ...more] = view.message.split("\n");
  const detail = [...more, ...(view.detail === undefined ? [] : view.detail.split("\n"))]
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const guidance: ReadonlyArray<Line> =
    view.suggestion !== undefined
      ? view.suggestion
          .replace(/^\s+/gm, "")
          .replace(/\n$/, "")
          .split("\n")
          .map((line) => textLine(line, GUTTER.length))
      : view.recovery !== undefined
        ? [
            textLine(`${view.recovery.instruction}:`, GUTTER.length),
            {
              indent: GUTTER.length * 2,
              cells: [{ segments: [{ text: view.recovery.command, tone: "accent" }] }],
            },
          ]
        : [];
  return drawLines([
    { glyph: glyphCell("error"), indent: 0, cells: [{ segments: segmentsOf(headline) }] },
    ...detail.map((line): Line => ({
      indent: GUTTER.length,
      cells: [{ segments: [{ text: line, tone: "muted" }] }],
    })),
    ...(guidance.length === 0 ? [] : [{ indent: 0, cells: [] }, ...guidance]),
  ]);
}

// clack draws prompt and spinner glyphs in column 0 followed by two spaces; the gutter keeps the
// glyph and starts text in column 2. Diamonds become the prompt glyph.
const CLACK_GLYPHS: Readonly<Record<string, Glyph | "keep">> = {
  "◆": "prompt",
  "◇": "prompt",
  "■": "error",
  "▲": "warning",
  "◒": "keep",
  "◐": "keep",
  "◓": "keep",
  "◑": "keep",
};
// oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/y;
// Sequences that leave the cursor in column 0: cursor-to-column and clack's move(-999, …).
// oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
const RETURNS_TO_COLUMN_ZERO = /^\u001b\[(?:[01]?G|\d{3,}D)$/;

/**
 * Wraps a terminal stream so clack's prompts and spinners follow the gutter: their glyphs map to
 * ours and every other line starts at column 2. The reported width shrinks by the gutter so clack
 * wraps inside it.
 */
export function gutterStream(stream: NodeJS.WriteStream): NodeJS.WriteStream {
  let atLineStart = true;
  let dropSpace = false;
  const transform = (chunk: string): string => {
    let out = "";
    let index = 0;
    while (index < chunk.length) {
      ANSI.lastIndex = index;
      const escape = ANSI.exec(chunk);
      if (escape !== null) {
        out += escape[0];
        if (RETURNS_TO_COLUMN_ZERO.test(escape[0])) atLineStart = true;
        index += escape[0].length;
        continue;
      }
      const char = chunk[index] ?? "";
      index += 1;
      if (char === "\n" || char === "\r") {
        out += char;
        atLineStart = true;
        dropSpace = false;
        continue;
      }
      if (dropSpace && char === " ") {
        dropSpace = false;
        continue;
      }
      dropSpace = false;
      if (!atLineStart) {
        out += char;
        continue;
      }
      atLineStart = false;
      const glyph = CLACK_GLYPHS[char];
      if (glyph === undefined) {
        out += `${GUTTER}${char}`;
      } else {
        out += glyph === "keep" ? char : stripVTControlCharacters(renderGlyph(glyph, stream));
        dropSpace = true;
      }
    }
    return out;
  };
  return new Proxy(stream, {
    get(target, property) {
      if (property === "write") {
        return (chunk: unknown, ...rest: Array<never>) =>
          target.write(
            typeof chunk === "string" ? transform(chunk) : (chunk as Uint8Array),
            ...rest,
          );
      }
      if (property === "columns") {
        return Math.max(20, (target.columns ?? 80) - GUTTER.length);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
