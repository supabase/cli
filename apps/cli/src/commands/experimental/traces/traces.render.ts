import { DateTime } from "effect";
import { sanitizeInlineName } from "../../../command-internal/http-errors.ts";
import { red, yellow, type ColorStream } from "../../../command-internal/colors.ts";
import { stringWidth } from "../../../command-internal/string-width.ts";
import {
  buildSpanTree,
  flattenSpanTree,
  summarizeTrace,
  type TraceSpanRecord,
} from "./traces.tree.ts";

const DEFAULT_TERMINAL_WIDTH = 80;
const SHORT_ID_LENGTH = 8;

export function shortenTraceId(id: string): string {
  return id.length <= SHORT_ID_LENGTH ? id : id.slice(0, SHORT_ID_LENGTH);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

function formatOffset(ms: number): string {
  return `+${formatDuration(ms)}`;
}

function padEnd(text: string, width: number): string {
  const pad = width - stringWidth(text);
  return pad > 0 ? text + " ".repeat(pad) : text;
}

function truncate(text: string, maxWidth: number): string {
  if (maxWidth <= 1 || stringWidth(text) <= maxWidth) return text;
  let out = "";
  for (const ch of text) {
    if (stringWidth(out + ch) > maxWidth - 1) break;
    out += ch;
  }
  return `${out}…`;
}

function treePrefix(
  isLastChild: boolean,
  ancestorHasMoreSiblings: ReadonlyArray<boolean>,
  glyphs: boolean,
): string {
  if (ancestorHasMoreSiblings.length === 0) return "";
  if (!glyphs) return "  ".repeat(ancestorHasMoreSiblings.length);
  const continuation = ancestorHasMoreSiblings.map((hasMore) => (hasMore ? "│  " : "   ")).join("");
  return `${continuation}${isLastChild ? "└─ " : "├─ "}`;
}

export interface TraceRenderInput {
  readonly traceId: string;
  readonly spans: ReadonlyArray<{
    readonly spanId: string;
    readonly parentSpanId: string | undefined;
    readonly name: string;
    readonly serviceName: string;
    readonly startNs: bigint;
    readonly durationNs: bigint;
    readonly isError: boolean;
    readonly hasReliableStart: boolean;
  }>;
}

/** Exact fractional milliseconds between two nanosecond instants; rounds only for display. */
function msBetween(laterNs: bigint, earlierNs: bigint): number {
  return Number(laterNs - earlierNs) / 1_000_000;
}

const UNKNOWN_START = "unknown";

/** The offset column's text: an exact "+Xms"/"Xs" relative to the trace origin, or `UNKNOWN_START`
 * when the span's own start_time didn't parse — never a number computed from the placeholder. */
function formatStart(span: TraceSpanRecord, summary: { readonly startNs: bigint }): string {
  return span.hasReliableStart
    ? formatOffset(msBetween(span.startNs, summary.startNs))
    : UNKNOWN_START;
}

/** Comfortable minimum span-column width for the bounded, truncating interactive layout. Below
 * this, bounding the column would floor the row wider than the real terminal, so the layout falls
 * back to content-driven (unbounded) sizing instead — same as non-interactive output. */
const MIN_SPAN_WIDTH = 12;

export interface RenderTraceOptions {
  /**
   * Whether output is going to an interactive terminal: drives Unicode tree glyphs (vs plain
   * two-space indentation) and width-bounded truncation. Driven by TTY status, not color support
   * — `color: true` on a piped stream (e.g. `CLICOLOR_FORCE`) must not truncate output meant for a
   * file or another program, and `color: false` on a real terminal (e.g. `NO_COLOR`) must still
   * produce rows bounded to its width.
   */
  readonly interactive: boolean;
  /** Whether to wrap error/slowest rows in ANSI color, independent of `interactive`. */
  readonly color: boolean;
  readonly terminalWidth?: number;
  readonly colorStream?: ColorStream;
}

/** Renders the trace summary line, span tree, and (when present) the first-error closing line. */
export function renderTrace(input: TraceRenderInput, options: RenderTraceOptions): string {
  const records: ReadonlyArray<TraceSpanRecord> = input.spans.map((s) => ({
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    label: `${sanitizeInlineName(s.name)} (${sanitizeInlineName(s.serviceName)})`,
    startNs: s.startNs,
    durationNs: s.durationNs,
    isError: s.isError,
    hasReliableStart: s.hasReliableStart,
  }));
  const flattened = flattenSpanTree(buildSpanTree(records));
  const summary = summarizeTrace(flattened);

  // The endpoint's own `meta.partial` is always true today (untagged/sampled spans are never
  // included), so the totals below always describe only the returned spans, not necessarily the
  // whole trace. Revisit this note if the API ever starts reporting `partial: false`.
  const summaryLine =
    `Trace ${shortenTraceId(input.traceId)} — ${formatDuration(summary.durationMs)}, ` +
    `${summary.spanCount} span${summary.spanCount === 1 ? "" : "s"}, ` +
    `${summary.errorSpanIds.length} error${summary.errorSpanIds.length === 1 ? "" : "s"}, ` +
    `started ${summary.hasReliableStart ? DateTime.formatIso(DateTime.makeUnsafe(summary.startMs)) : UNKNOWN_START}` +
    " (partial — untagged/sampled spans omitted)";

  if (flattened.length === 0) {
    return `${summaryLine}\n`;
  }

  const spanCells = flattened.map(({ span, isLastChild, ancestorHasMoreSiblings }) => {
    const prefix = treePrefix(isLastChild, ancestorHasMoreSiblings, options.interactive);
    const marker =
      span.spanId === summary.slowestNonRootSpanId
        ? options.interactive
          ? " ⏱"
          : " [slowest]"
        : "";
    const errorMarker = span.isError ? (options.interactive ? " ✗" : " [error]") : "";
    return { prefix, label: span.label, marker: `${marker}${errorMarker}` };
  });

  const terminalWidth = options.terminalWidth ?? DEFAULT_TERMINAL_WIDTH;
  const startWidth = Math.max(
    5,
    ...flattened.map((f) => stringWidth(formatStart(f.span, summary))),
  );
  const durationWidth = Math.max(
    8,
    ...flattened.map((f) => stringWidth(formatDuration(Number(f.span.durationNs) / 1_000_000))),
  );
  const idWidth = SHORT_ID_LENGTH;
  const fixedWidth = startWidth + 2 + durationWidth + 2 + idWidth;
  const boundedLayout = options.interactive && terminalWidth - fixedWidth - 2 >= MIN_SPAN_WIDTH;
  const spanWidth = boundedLayout
    ? terminalWidth - fixedWidth - 2
    : Math.max(...spanCells.map((c) => stringWidth(c.prefix + c.label + c.marker)), "SPAN".length);

  const header = `${padEnd("SPAN", spanWidth)}  ${padEnd("START", startWidth)}  ${padEnd("DURATION", durationWidth)}  ID`;

  const rows = flattened.map((entry, index) => {
    const cell = spanCells[index]!;
    // Reserve room for the marker and truncate only the indentation/label ahead of it, so a long
    // label or deep indentation can't push the error/slowest marker past the column and silently
    // drop it — it's otherwise a span's only row-level sign of "slowest" when it's also colored
    // red for being an error.
    const markerWidth = stringWidth(cell.marker);
    const spanText = boundedLayout
      ? `${truncate(`${cell.prefix}${cell.label}`, Math.max(1, spanWidth - markerWidth))}${cell.marker}`
      : `${cell.prefix}${cell.label}${cell.marker}`;
    const start = formatStart(entry.span, summary);
    const duration = formatDuration(Number(entry.span.durationNs) / 1_000_000);
    const id = shortenTraceId(sanitizeInlineName(entry.span.spanId));
    const line = `${padEnd(spanText, spanWidth)}  ${padEnd(start, startWidth)}  ${padEnd(duration, durationWidth)}  ${id}`;
    if (!options.color) return line;
    const colorStream = options.colorStream ?? process.stdout;
    if (entry.span.isError) return red(line, colorStream);
    if (entry.span.spanId === summary.slowestNonRootSpanId) return yellow(line, colorStream);
    return line;
  });

  const closingLine =
    summary.firstErrorSpanId !== undefined
      ? `\nTrace has errors. First error span: ${shortenTraceId(sanitizeInlineName(summary.firstErrorSpanId))}\n`
      : "";

  return `${summaryLine}\n\n${header}\n${rows.join("\n")}\n${closingLine}`;
}
