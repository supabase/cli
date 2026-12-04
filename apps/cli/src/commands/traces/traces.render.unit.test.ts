import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderTrace, shortenTraceId, type TraceRenderInput } from "./traces.render.ts";

const PLAIN = { hasColors: () => false };
const COLOURED = { hasColors: () => true };

beforeEach(() => {
  // Neutralize the ambient environment so the color gate only reacts to the injected stream;
  // see colors.unit.test.ts for the same pattern.
  vi.stubEnv("NO_COLOR", "");
  vi.stubEnv("CLICOLOR", "");
  vi.stubEnv("CLICOLOR_FORCE", "");
  vi.stubEnv("CI", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

interface MsSpanInput {
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly serviceName: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly isError: boolean;
  readonly hasReliableStart?: boolean;
}

function msToNs(ms: number): bigint {
  return BigInt(Math.round(ms * 1_000_000));
}

/** Test spans are specified in millisecond-friendly units; convert to the nanosecond-precise
 * shape `renderTrace` consumes. Defaults `partial` to `false` so existing exact-match assertions
 * aren't affected; tests for the partial-trace note pass it explicitly. */
function trace(spans: ReadonlyArray<MsSpanInput>, partial = false): TraceRenderInput {
  return {
    traceId: "7f3a9c2b1e4d5678abcdef0123456789",
    partial,
    spans: spans.map((s) => ({
      spanId: s.spanId,
      parentSpanId: s.parentSpanId,
      name: s.name,
      serviceName: s.serviceName,
      startNs: msToNs(s.startMs),
      durationNs: msToNs(s.endMs - s.startMs),
      isError: s.isError,
      hasReliableStart: s.hasReliableStart ?? true,
    })),
  };
}

const baseSpan = {
  serviceName: "api",
};

describe("shortenTraceId", () => {
  it("keeps only the first 8 characters of a longer id", () => {
    expect(shortenTraceId("7f3a9c2b1e4d5678")).toBe("7f3a9c2b");
  });

  it("returns a short id unchanged", () => {
    expect(shortenTraceId("abc")).toBe("abc");
  });
});

describe("renderTrace", () => {
  it("prints a summary line with the shortened trace id, duration, span count, errors, and start time", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "app.request",
          startMs: 0,
          endMs: 100,
          isError: false,
        },
      ]),
      { interactive: false, color: false },
    );
    expect(output).toContain(
      "Trace 7f3a9c2b — 100ms, 1 span, 0 errors, started 1970-01-01T00:00:00.000Z",
    );
  });

  it("notes a partial trace in the summary line so totals aren't mistaken for the whole trace", () => {
    const output = renderTrace(
      trace(
        [
          {
            ...baseSpan,
            spanId: "root",
            parentSpanId: undefined,
            name: "app.request",
            startMs: 0,
            endMs: 100,
            isError: false,
          },
        ],
        true,
      ),
      { interactive: false, color: false },
    );
    expect(output).toContain(
      "Trace 7f3a9c2b — 100ms, 1 span, 0 errors, started 1970-01-01T00:00:00.000Z " +
        "(partial — untagged/sampled spans omitted)",
    );
  });

  it("omits the partial note from the summary line when the response isn't partial", () => {
    const output = renderTrace(
      trace(
        [
          {
            ...baseSpan,
            spanId: "root",
            parentSpanId: undefined,
            name: "app.request",
            startMs: 0,
            endMs: 100,
            isError: false,
          },
        ],
        false,
      ),
      { interactive: false, color: false },
    );
    expect(output).not.toContain("partial");
  });

  it("marks the slowest non-root span and lists the first error span in the closing line", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "app.request",
          startMs: 0,
          endMs: 1000,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "fast",
          parentSpanId: "root",
          name: "fast.step",
          startMs: 0,
          endMs: 10,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "slow",
          parentSpanId: "root",
          name: "slow.step",
          startMs: 0,
          endMs: 900,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "broken",
          parentSpanId: "root",
          name: "broken.step",
          startMs: 0,
          endMs: 5,
          isError: true,
        },
      ]),
      { interactive: false, color: false },
    );
    expect(output).toContain("slow.step (api) [slowest]");
    expect(output).toContain("broken.step (api) [error]");
    expect(output).toContain("Trace has errors. First error span: broken");
  });

  it("appends the span's service name to its label", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "db.query",
          serviceName: "postgrest",
          startMs: 0,
          endMs: 10,
          isError: false,
        },
      ]),
      { interactive: false, color: false },
    );
    expect(output).toContain("db.query (postgrest)");
  });

  it("strips control characters and ANSI escape sequences from a customer-controlled span name", () => {
    const hostile = "evil\u001b[31m;rm -rf\u0007 span";
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: hostile,
          startMs: 0,
          endMs: 10,
          isError: false,
        },
      ]),
      { interactive: false, color: false },
    );
    expect(output).toContain("evil[31m;rm -rf span (api)");
    expect(output.includes("\u001b")).toBe(false);
    expect(output.includes("\u0007")).toBe(false);
  });

  it("strips control characters and ANSI escape sequences from a customer-controlled span id", () => {
    const hostileId = "evil\u001b[31m;rm -rf\u0007span";
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: hostileId,
          parentSpanId: undefined,
          name: "app.request",
          startMs: 0,
          endMs: 10,
          isError: true,
        },
      ]),
      { interactive: false, color: false },
    );
    expect(output.includes("\u001b")).toBe(false);
    expect(output.includes("\u0007")).toBe(false);
    expect(output).toContain(`First error span: ${shortenTraceId("evil[31m;rm -rf")}`);
  });

  it("keeps a span with an unparseable start time visible, without corrupting the trace summary or sibling offsets", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "app.request",
          startMs: 1_000,
          endMs: 1_500,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "normal-child",
          parentSpanId: "root",
          name: "normal.step",
          startMs: 1_100,
          endMs: 1_200,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "bad-timestamp-child",
          parentSpanId: "root",
          name: "broken.step",
          startMs: 0,
          endMs: 50,
          isError: false,
          hasReliableStart: false,
        },
      ]),
      { interactive: false, color: false },
    );
    // The trace's reported start/offsets still reflect the two reliable spans (epoch 1000ms in),
    // not the placeholder epoch-0 value the unreliable span carries internally.
    expect(output).toContain("started 1970-01-01T00:00:01.000Z");
    expect(output).toContain("normal.step (api)");
    expect(output).toMatch(/normal\.step \(api\).*\+100ms/);
    expect(output).toContain("broken.step (api)");
    expect(output).toMatch(/broken\.step \(api\)\s+unknown/);
  });

  it("indents nested spans with ASCII spacing and no color when not interactive", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 10,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          name: "child.op",
          startMs: 1,
          endMs: 5,
          isError: true,
        },
      ]),
      { interactive: false, color: false, colorStream: COLOURED },
    );
    expect(output).toContain("  child.op");
    expect(output).not.toContain("\u001b[");
  });

  it("indents nested spans with Unicode tree glyphs and colors an error row when interactive", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 10,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          name: "child.op",
          startMs: 1,
          endMs: 5,
          isError: true,
        },
      ]),
      { interactive: true, color: true, colorStream: COLOURED },
    );
    expect(output).toContain("└─ child.op");
    expect(output).toContain("\u001b[");
  });

  it("renders plain text with no color when the stream doesn't support it, even with color requested", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 10,
          isError: true,
        },
      ]),
      { interactive: true, color: true, colorStream: PLAIN },
    );
    expect(output).not.toContain("\u001b[");
  });

  it("doesn't truncate a long label when output isn't interactive, even with color forced", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 100,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          name: "a".repeat(80),
          startMs: 1,
          endMs: 50,
          isError: false,
        },
      ]),
      // CLICOLOR_FORCE-style: color requested on a piped (non-interactive) stream must not
      // truncate output meant for a file or another program.
      { interactive: false, color: true, terminalWidth: 40, colorStream: COLOURED },
    );
    expect(output).toContain("a".repeat(80));
    expect(output).not.toContain("…");
  });

  it("still bounds and truncates a long label on a real narrow terminal with color suppressed", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 100,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          name: "a".repeat(80),
          startMs: 1,
          endMs: 50,
          isError: false,
        },
      ]),
      // NO_COLOR-style: suppressing color on a real, narrow terminal must not produce
      // unbounded-width rows.
      { interactive: true, color: false, terminalWidth: 40, colorStream: PLAIN },
    );
    expect(output).toContain("…");
    expect(output).not.toContain("\u001b[");
  });

  it("falls back to unbounded (but still interactive) layout when the terminal is too narrow to bound usefully", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 100,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          name: "a normal label",
          startMs: 1,
          endMs: 50,
          isError: false,
        },
      ]),
      // Too narrow for even the minimum bounded span column (fixedWidth + MIN_SPAN_WIDTH + 2).
      { interactive: true, color: false, terminalWidth: 20 },
    );
    // Unicode glyphs still render (interactive), but the label isn't truncated.
    expect(output).toContain("└─ a normal label");
    expect(output).not.toContain("…");
  });

  it("reserves room for the slowest/error markers so truncating a long label can't hide them", () => {
    const output = renderTrace(
      trace([
        {
          ...baseSpan,
          spanId: "root",
          parentSpanId: undefined,
          name: "root.op",
          startMs: 0,
          endMs: 100,
          isError: false,
        },
        {
          ...baseSpan,
          spanId: "child",
          parentSpanId: "root",
          // Long enough that a narrow terminal must truncate it; also the only non-root span, so
          // it's trivially the slowest, and it's also marked as an error — both markers apply.
          name: "a".repeat(80),
          startMs: 1,
          endMs: 50,
          isError: true,
        },
      ]),
      { interactive: true, color: true, terminalWidth: 40, colorStream: COLOURED },
    );

    const childLine = output.split("\n").find((line) => line.includes("…"));
    expect(childLine).toBeDefined();
    expect(childLine).toContain("⏱");
    expect(childLine).toContain("✗");
  });
});
