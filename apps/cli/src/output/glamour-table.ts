import { stripVTControlCharacters } from "node:util";

import type { ColorStream } from "../command-internal/colors.ts";
import { formatStatus } from "./status.ts";
import { formatAge } from "../command-internal/age.format.ts";
import { GUTTER, detailRows, emptyNote, fitsLabelColumn } from "../shared/output/gutter.ts";
import { nextLookOn } from "../shared/output/look.ts";
import { drawBlocks } from "../ui/active.ts";
import { muted, plainOf, rich, withTone } from "../ui/text.ts";
import type { Rich, Text } from "../ui/text.ts";

/**
 * What a column holds, which decides its terminal styling (see docs/adr/0036-cli-colour-system.md):
 * `primary` is what the row is (bold), `id` is something people copy (plain, never shortened),
 * `status` is an API state (`● Label` in its tone), `meta` is supporting detail (dim), `time` is
 * a timestamp shown as an age (`3d ago`), and `data` is query output shown exactly as returned.
 */
type ColumnKind = "primary" | "id" | "status" | "meta" | "time" | "plain" | "data";

/**
 * A column header: one name for both layouts, or a terminal label and column kind beside the
 * established piped name. Primary and meta columns shrink with `…` to fit the terminal.
 */
export type TableHeader =
  | string
  | { readonly piped?: string; readonly terminal: string; readonly kind?: ColumnKind };

const pipedHeader = (header: TableHeader): string =>
  typeof header === "string" ? header : (header.piped ?? header.terminal.toUpperCase());
const terminalHeader = (header: TableHeader): string =>
  shortTimeLabel(typeof header === "string" ? titleCase(header) : header.terminal);

/** "Created At (UTC)" reads as "Created" once the value is an age. */
const shortTimeLabel = (label: string): string =>
  TIME_HEADER.test(label) ? label.replace(/\s+At\b/i, "").replace(/\s*\(UTC\)/i, "") : label;

const TIME_HEADER = /\b(created|updated|inserted|deleted|last|expires?)\b.*|\(UTC\)/i;
// Columns that describe a setting someone turns on or off; every other true/false is a fact.
const TOGGLE_HEADER = /enabled|active|allowed|required|verified/i;

/** The stream a table is written to; its TTY flag picks the terminal or piped layout. */
export interface TableStream extends ColorStream {
  readonly isTTY?: boolean | undefined;
  readonly columns?: number | undefined;
}

const TERMINAL_INDENT = GUTTER;
const TERMINAL_COLUMN_GAP = "   ";
const ACRONYMS = new Set([
  "ID",
  "API",
  "URL",
  "UTC",
  "JWT",
  "SSO",
  "SAML",
  "DB",
  "IP",
  "PITR",
  "WALG",
]);

/** Renders an established upper-case header in Title Case, keeping acronyms upper-case. */
const titleCase = (header: string): string =>
  header.replace(/[A-Z]+/g, (word) =>
    ACRONYMS.has(word) ? word : `${word[0]}${word.slice(1).toLowerCase()}`,
  );

/**
 * Renders a table: borderless with a green Title Case header on a terminal, and the established
 * `|`-separated format when piped so scripts keep working. See docs/adr/0036-cli-colour-system.md.
 */
export function renderGlamourTable(
  headers: ReadonlyArray<TableHeader>,
  rows: ReadonlyArray<ReadonlyArray<Text>>,
  stream: TableStream = process.stdout,
  /** What a terminal shows when there are no rows, e.g. "No preview branches". */
  empty = "Nothing to show",
): string {
  if (!nextLookOn(stream))
    return renderPipedTable(
      headers.map(pipedHeader),
      rows.map((row) => row.map(plainOf)),
    );
  if (rows.length === 0) return emptyNote(empty, stream);
  // A PROPERTY/VALUE table is already a detail view; show it as label/value rows.
  if (headers.length === 2 && /^(property|key|field)$/i.test(pipedHeader(headers[0] ?? ""))) {
    return `\n${detailRows(
      rows.map(([cell = "", value = ""]) => {
        const label = plainOf(cell);
        const name = shortTimeLabel(titleCase(label));
        const kind = columnKind(label);
        return [name, detailValue(value, kind, name)] as const;
      }),
      stream,
    )}`;
  }
  const labels = headers.map(terminalHeader);
  const kinds = headers.map(columnKind);
  // One record reads better as a detail view than as a one-row table. A label too long for the
  // label column would push its values out of line with the rows around it, so such a record
  // stays a table when the table fits the terminal.
  if (
    rows.length === 1 &&
    headers.length >= 3 &&
    (labels.every(fitsLabelColumn) || !fitsTerminal(labels, kinds, rows[0] ?? [], stream))
  ) {
    const row = rows[0] ?? [];
    return `${detailRows(
      labels.map(
        (label, index) => [label, detailValue(row[index] ?? "", kinds[index], label)] as const,
      ),
      stream,
    )}`;
  }
  return renderTerminalTable(labels, kinds, rows, stream);
}

/** Whether a one-row table fits the terminal without shortening any cell. */
const fitsTerminal = (
  labels: ReadonlyArray<string>,
  kinds: ReadonlyArray<ColumnKind>,
  row: ReadonlyArray<Text>,
  stream: TableStream,
): boolean => {
  const widths = labels.map((label, index) => {
    const cell = row[index] ?? "";
    const shown =
      typeof cell === "string"
        ? relabel(stripVTControlCharacters(cell), kinds[index], label)
        : cell;
    return Math.max(label.length, plainOf(shown).length || 1);
  });
  const width =
    TERMINAL_INDENT.length +
    widths.reduce((sum, value) => sum + value, 0) +
    TERMINAL_COLUMN_GAP.length * (widths.length - 1);
  return width <= (stream.columns ?? 100);
};

/** A column's kind: declared, or inferred for Status and timestamp columns. */
const columnKind = (header: TableHeader): ColumnKind => {
  const name = typeof header === "string" ? header : header.terminal;
  // A timestamp column declared as plain metadata still reads as an age.
  if (typeof header !== "string" && header.kind === "meta" && TIME_HEADER.test(name)) return "time";
  if (typeof header !== "string" && header.kind !== undefined) return header.kind;
  if (/\bstatus$/i.test(name)) return "status";
  if (TIME_HEADER.test(name)) return "time";
  return "plain";
};

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/;

/**
 * The value people read for a cell: statuses as `● Label`, timestamps as an age, and true/false as
 * Yes/No for facts or Enabled/Disabled for settings, with the "off" word dim.
 */
const relabel = (cell: string, kind: ColumnKind | undefined, label: string): Text => {
  if (kind === "data") return cell;
  if (kind === "status") return formatStatus(cell);
  if (kind === "time" && TIMESTAMP.test(cell)) {
    const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(cell) ? cell : `${cell.replace(" ", "T")}Z`;
    // oxlint-disable-next-line effecttsgo/global-date -- a pure renderer; the age is display-only
    const age = formatAge(iso, Date.now());
    return age === "" ? cell : /^\d+s$/.test(age) ? "just now" : `${age} ago`;
  }
  if (cell === "true") return TOGGLE_HEADER.test(label) ? "Enabled" : "Yes";
  if (cell === "false") return [muted(TOGGLE_HEADER.test(label) ? "Disabled" : "No")];
  return cell;
};

const detailValue = (cell: Text, kind: ColumnKind | undefined, label: string): Text => {
  if (typeof cell !== "string") return cell;
  if (cell.trim() === "") return [muted("–")];
  const value = relabel(cell, kind, label);
  return kind === "meta" || kind === "time" ? withTone(value, "muted") : value;
};

const MIN_SHRUNK_WIDTH = 8;
const MIN_PRIMARY_WIDTH = 16;

/** Shortens a cell to `width` columns with `…`; a shortened cell loses its styling. */
const fitCell = (cell: Text, width: number): Text => {
  const plain = plainOf(cell);
  return plain.length <= width ? cell : `${plain.slice(0, Math.max(0, width - 1))}…`;
};

function renderTerminalTable(
  headers: ReadonlyArray<string>,
  kinds: ReadonlyArray<ColumnKind>,
  sourceRows: ReadonlyArray<ReadonlyArray<Text>>,
  stream: TableStream,
): string {
  const shrinkable = kinds.map((kind) => kind === "primary" || kind === "meta");
  const styleCell = (cell: Text, kind: ColumnKind | undefined): Rich => {
    if (plainOf(cell).trim() === "") return kind === "data" ? rich(cell) : [muted("–")];
    switch (kind) {
      case "primary":
        return rich(cell).map((span) => ({ ...span, bold: true }));
      case "meta":
      case "time":
        return withTone(cell, "muted");
      default:
        return rich(cell);
    }
  };
  // Relabelled cells change width, so they are prepared before measuring.
  // The terminal draws its own colours, so escape codes a caller put in a string cell are dropped;
  // a cell that needs its own tones passes them as rich text.
  const preparedRows = sourceRows.map((row) =>
    row.map((cell, index) => {
      if (typeof cell !== "string") return cell;
      const plain = stripVTControlCharacters(cell);
      return plain.trim() === "" ? plain : relabel(plain, kinds[index], headers[index] ?? "");
    }),
  );
  const displayWidth = (cell: Text) => plainOf(cell).length;
  const widths = headers.map((header, columnIndex) =>
    Math.max(
      displayWidth(header),
      ...preparedRows.map((row) => displayWidth(row[columnIndex] || "–")),
    ),
  );
  // Fit the terminal by shortening the widest descriptive column until the table fits or none can
  // shrink further.
  const available = (stream.columns ?? 100) - TERMINAL_INDENT.length;
  const total = () =>
    widths.reduce((sum, width) => sum + width, 0) +
    TERMINAL_COLUMN_GAP.length * (widths.length - 1);
  // Supporting detail gives way before the column that names the row, one character at a time,
  // and no column gets narrower than its floor or its own header.
  for (const kind of ["meta", "primary"] as const) {
    const kindFloor = kind === "primary" ? MIN_PRIMARY_WIDTH : MIN_SHRUNK_WIDTH;
    const floorOf = (index: number) => Math.max(kindFloor, displayWidth(headers[index] ?? ""));
    while (total() > available) {
      let widest = -1;
      widths.forEach((width, index) => {
        if (kinds[index] !== kind || width <= floorOf(index)) return;
        if (widest === -1 || width > (widths[widest] ?? 0)) widest = index;
      });
      if (widest === -1) break;
      widths[widest] = (widths[widest] ?? 0) - 1;
    }
  }
  const rows = preparedRows.map((row) =>
    row.map((cell, index) => {
      if (kinds[index] === "status") return rich(cell);
      const fitted = shrinkable[index] === true ? fitCell(cell, widths[index] ?? 0) : cell;
      return styleCell(fitted, kinds[index]);
    }),
  );
  return `\n${drawBlocks([{ _tag: "Table", indent: TERMINAL_INDENT.length, headers, widths, rows }])}`;
}

/**
 * The established piped format: a blank line, a decorative empty line, the header row, a dash
 * separator, each data row, and a trailing blank line. Each cell is padded to the column width and
 * wrapped with one space on each side.
 */
function renderPipedTable(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string {
  const widths = headers.map((header, columnIndex) =>
    Math.max(header.length, ...rows.map((row) => (row[columnIndex] ?? "").length)),
  );

  const renderRow = (cells: ReadonlyArray<string>): string =>
    "  " +
    cells.map((cell, columnIndex) => " " + cell.padEnd(widths[columnIndex] ?? 0) + " ").join("|");

  const separator = "  " + widths.map((width) => "-".repeat(width + 2)).join("|");

  const lines: string[] = [];
  lines.push("");
  lines.push("  ");
  lines.push(renderRow(headers));
  lines.push(separator);
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  lines.push("");
  return lines.join("\n") + "\n";
}
