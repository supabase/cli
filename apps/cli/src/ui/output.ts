import { Schema } from "effect";

import { Terminal, TerminalTheme } from "@supabase/ui-terminal";

import { Rich } from "./text.ts";

/** Column 0 of the gutter: a glyph in its tone. */
export const GlyphCell = Schema.Struct({ text: Schema.String, tone: TerminalTheme.Tone });
export type GlyphCell = typeof GlyphCell.Type;

const Indented = Schema.Struct({ indent: Schema.Finite, text: Rich });

/** One piece of terminal output in the gutter layout. */
export const Block = Schema.Union([
  Schema.TaggedStruct("Status", { glyph: GlyphCell, lines: Schema.Array(Rich) }),
  Schema.TaggedStruct("Lines", { lines: Schema.Array(Indented) }),
  Schema.TaggedStruct("Details", {
    indent: Schema.Finite,
    labelWidth: Schema.Finite,
    rows: Schema.Array(Schema.Struct({ label: Schema.String, value: Rich })),
  }),
  Schema.TaggedStruct("NextStep", { benefit: Rich, command: Schema.String }),
  Schema.TaggedStruct("Failure", {
    glyph: GlyphCell,
    headline: Rich,
    detail: Schema.Array(Schema.String),
    guidance: Schema.Array(Indented),
  }),
  Schema.TaggedStruct("Table", {
    indent: Schema.Finite,
    headers: Schema.Array(Schema.String),
    widths: Schema.Array(Schema.Finite),
    rows: Schema.Array(Schema.Array(Rich)),
  }),
]);
export type Block = typeof Block.Type;

const GUTTER = 2;
const COLUMN_GAP = 3;

const Spans = <Msg>(h: Terminal.H<Msg>, text: Rich) =>
  text.map((span) =>
    h.text
      .style({
        ...(span.tone === undefined ? {} : { tone: span.tone }),
        ...(span.bold === true ? { bold: true } : {}),
        flexShrink: 1,
      })
      .children(span.text),
  );

const Blank = <Msg>(h: Terminal.H<Msg>) => h.box.style({ height: 1 }).children();

const Row = <Msg>(h: Terminal.H<Msg>, { indent, text }: typeof Indented.Type) =>
  text.length === 0
    ? Blank(h)
    : h.box.style({ flexDirection: "row", paddingLeft: indent }).children(Spans(h, text));

/** A glyph in column 0 with its text from column 2. */
const GlyphRow = <Msg>(h: Terminal.H<Msg>, glyph: GlyphCell, text: Rich) =>
  h.box
    .style({ flexDirection: "row", gap: 1 })
    .children(
      h.text.style({ tone: glyph.tone, width: 1 }).children(glyph.text),
      h.box.style({ flexDirection: "row", flexShrink: 1 }).children(Spans(h, text)),
    );

/** Cells laid out in fixed columns; the last one takes what is left. */
const Columns = <Msg>(
  h: Terminal.H<Msg>,
  cells: ReadonlyArray<Rich>,
  widths: ReadonlyArray<number>,
  indent: number,
) =>
  h.box.style({ flexDirection: "row", paddingLeft: indent }).children(
    cells.map((cell, index) => {
      const width = widths[index];
      return h.box
        .style({
          flexDirection: "row",
          ...(width === undefined ? { flexShrink: 1 } : { width, flexShrink: 0 }),
        })
        .children(Spans(h, cell));
    }),
  );

const view = <Msg>(h: Terminal.H<Msg>, block: Block) => {
  switch (block._tag) {
    case "Status": {
      const [first = [], ...rest] = block.lines;
      return [
        GlyphRow(h, block.glyph, first),
        ...rest.map((text) => Row(h, { indent: GUTTER, text })),
      ];
    }
    case "Lines":
      return block.lines.map((line) => Row(h, line));
    case "Details":
      return block.rows.map(({ label, value }) =>
        Columns(h, [[{ text: label }], value], [block.labelWidth], block.indent),
      );
    case "NextStep":
      return [
        Row(h, { indent: GUTTER, text: [...block.benefit, { text: ":" }] }),
        Row(h, { indent: GUTTER * 2, text: [{ text: block.command, tone: "accent" }] }),
      ];
    case "Failure":
      return [
        GlyphRow(h, block.glyph, block.headline),
        ...block.detail.map((line) =>
          Row(h, { indent: GUTTER, text: [{ text: line, tone: "muted" }] }),
        ),
        ...(block.guidance.length === 0
          ? []
          : [Blank(h), ...block.guidance.map((line) => Row(h, line))]),
      ];
    case "Table": {
      const widths = block.widths.slice(0, -1).map((width) => width + COLUMN_GAP);
      return [
        Columns(
          h,
          block.headers.map((header) => [{ text: header, tone: "info", bold: true }]),
          widths,
          block.indent,
        ),
        ...block.rows.map((row) => Columns(h, row, widths, block.indent)),
      ];
    }
  }
};

/** Terminal output in the gutter layout: status lines, details, tables, next steps and errors. */
export const Output = Terminal.component({
  name: "Output",
  props: Schema.Struct({ blocks: Schema.Array(Block) }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.box
      .style({ flexDirection: "column" })
      .children(h.props.blocks.flatMap((block) => view(h, block))),
});
