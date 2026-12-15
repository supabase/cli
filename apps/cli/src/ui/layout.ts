import { UiSchema } from "@effect/ui";
import { Schema } from "effect";

import { Terminal, TerminalTheme } from "@supabase/ui-terminal";

import { Segment } from "./rich.ts";

/** A part of a line; `width` fixes its columns, as a label column does. */
const Cell = Schema.Struct({
  segments: Schema.Array(Segment),
  width: Schema.optionalKey(Schema.Finite),
});

/**
 * One row of the gutter layout: an optional glyph in column 0, then cells from column 2. A line
 * without a glyph starts at `indent`; a line with no cells is blank.
 */
const Line = Schema.Struct({
  glyph: Schema.optionalKey(Schema.Struct({ text: Schema.String, tone: TerminalTheme.Tone })),
  indent: Schema.Finite,
  cells: Schema.Array(Cell),
});
export type Line = typeof Line.Type;
export type Cell = typeof Cell.Type;

/**
 * Rows in the gutter layout every terminal block shares: status lines, label/value rows, tables,
 * errors and next steps are all built from these.
 */
export const Lines = Terminal.component({
  name: "Lines",
  props: Schema.Struct({ lines: Schema.Array(Line) }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Redrawn: {} }),
}).make({
  init: () => ({}),
  update: { Redrawn: ($) => $.model },
  view: (h) =>
    h.box.style({ flexDirection: "column" }).children(
      h.props.lines.map((line) => {
        if (line.cells.length === 0 && line.glyph === undefined) {
          return h.box.style({ height: 1 }).children();
        }
        const cells = line.cells.map((cell, index) => {
          const last = index === line.cells.length - 1;
          return h.box
            .style({
              flexDirection: "row",
              ...(cell.width === undefined ? {} : { width: cell.width }),
              flexShrink: last && cell.width === undefined ? 1 : 0,
            })
            .children(
              cell.segments.map((segment) =>
                h.text
                  .style({
                    ...(segment.tone === undefined ? {} : { tone: segment.tone }),
                    ...(segment.bold === true ? { bold: true } : {}),
                    ...(segment.dim === true ? { dim: true } : {}),
                    flexShrink: 1,
                  })
                  .children(segment.text),
              ),
            );
        });
        return line.glyph === undefined
          ? h.box.style({ flexDirection: "row", paddingLeft: line.indent }).children(cells)
          : h.box
              .style({ flexDirection: "row", gap: 1 })
              .children(
                h.text.style({ tone: line.glyph.tone, width: 1 }).children(line.glyph.text),
                h.box.style({ flexDirection: "row", flexShrink: 1 }).children(cells),
              );
      }),
    ),
});
