import { describe, expect, it } from "vitest";

import {
  buildSpanTree,
  flattenSpanTree,
  summarizeTrace,
  type TraceSpanRecord,
} from "./traces.tree.ts";

interface SpanOverrides {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly label?: string;
  readonly isError?: boolean;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly hasReliableStart?: boolean;
}

function msToNs(ms: number): bigint {
  return BigInt(Math.round(ms * 1_000_000));
}

function span(overrides: SpanOverrides): TraceSpanRecord {
  const { startMs = 0, endMs = 1, ...rest } = overrides;
  return {
    parentSpanId: undefined,
    label: overrides.spanId,
    isError: false,
    hasReliableStart: true,
    ...rest,
    startNs: msToNs(startMs),
    durationNs: msToNs(endMs - startMs),
  };
}

function ids(nodes: ReturnType<typeof buildSpanTree>): ReadonlyArray<string> {
  return nodes.map((node) => node.span.spanId);
}

describe("buildSpanTree", () => {
  it("nests children under their parent, ordered by start", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0 }),
      span({ spanId: "second-child", parentSpanId: "root", startMs: 20 }),
      span({ spanId: "first-child", parentSpanId: "root", startMs: 10 }),
    ]);

    expect(ids(tree)).toEqual(["root"]);
    expect(ids(tree[0]!.children)).toEqual(["first-child", "second-child"]);
  });

  it("orders sub-millisecond-apart children correctly instead of treating them as simultaneous", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 10 }),
      // Both spans start within the same millisecond (1ms), ~800ns apart — a `Date.parse`-based
      // millisecond timestamp would make these compare equal and leave their order undefined.
      span({ spanId: "second", parentSpanId: "root", startMs: 1.0009, endMs: 2 }),
      span({ spanId: "first", parentSpanId: "root", startMs: 1.0001, endMs: 2 }),
    ]);

    expect(ids(tree[0]!.children)).toEqual(["first", "second"]);
  });

  it("keeps multiple top-level spans as separate roots, ordered by start", () => {
    const tree = buildSpanTree([
      span({ spanId: "b", startMs: 10 }),
      span({ spanId: "a", startMs: 0 }),
    ]);

    expect(ids(tree)).toEqual(["a", "b"]);
  });

  it("surfaces a span whose parent is missing from the response as an extra root", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0 }),
      span({ spanId: "orphan", parentSpanId: "does-not-exist", startMs: 5 }),
    ]);

    expect(ids(tree)).toEqual(["root", "orphan"]);
  });

  it("nests arbitrarily deep", () => {
    const tree = buildSpanTree([
      span({ spanId: "l0", startMs: 0 }),
      span({ spanId: "l1", parentSpanId: "l0", startMs: 1 }),
      span({ spanId: "l2", parentSpanId: "l1", startMs: 2 }),
      span({ spanId: "l3", parentSpanId: "l2", startMs: 3 }),
    ]);

    expect(ids(tree[0]!.children)).toEqual(["l1"]);
    expect(ids(tree[0]!.children[0]!.children)).toEqual(["l2"]);
    expect(ids(tree[0]!.children[0]!.children[0]!.children)).toEqual(["l3"]);
  });

  it("keeps a child nested under its parent even when it started earlier (clock skew)", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 10 }),
      span({ spanId: "child", parentSpanId: "root", startMs: 5 }),
    ]);

    expect(ids(tree)).toEqual(["root"]);
    expect(ids(tree[0]!.children)).toEqual(["child"]);
  });

  it("keeps a zero-duration span in the tree", () => {
    const tree = buildSpanTree([span({ spanId: "instant", startMs: 5, endMs: 5 })]);

    expect(tree).toHaveLength(1);
    expect(tree[0]!.span.durationNs).toBe(0n);
  });

  it("breaks a parent cycle instead of dropping the spans or recursing forever", () => {
    const tree = buildSpanTree([
      span({ spanId: "a", parentSpanId: "b", startMs: 0 }),
      span({ spanId: "b", parentSpanId: "a", startMs: 1 }),
    ]);

    const flattened = flattenSpanTree(tree).map(({ span: s }) => s.spanId);
    expect(flattened.sort()).toEqual(["a", "b"]);
  });

  it("keeps a valid descendant of a cycle member attached, even when it sorts before the cycle", () => {
    const tree = buildSpanTree([
      // "child" has a perfectly valid parent ("a") and isn't itself part of the cycle, but sorts
      // earliest — a naive "promote whichever unvisited span starts earliest" sweep would make it
      // its own disconnected root instead of discovering it's really a's child.
      span({ spanId: "child", parentSpanId: "a", startMs: 0 }),
      span({ spanId: "a", parentSpanId: "b", startMs: 5 }),
      span({ spanId: "b", parentSpanId: "a", startMs: 10 }),
    ]);

    // One top-level root: "child" never becomes its own disconnected root just because it sorted
    // earliest. Which cycle member (a or b) ends up as that root is an arbitrary, equally valid
    // choice — only that nothing is dropped and nothing extra gets promoted.
    expect(tree).toHaveLength(1);
    expect(["a", "b"]).toContain(tree[0]!.span.spanId);
    const flattenedIds = flattenSpanTree(tree).map(({ span: s }) => s.spanId);
    expect(flattenedIds.sort()).toEqual(["a", "b", "child"]);
  });

  it("dedupes a repeated span id instead of crashing, keeping the first occurrence", () => {
    // "At least once" ingestion can redeliver a span. The second "b" here claims an unknown
    // parent ("zz"); keeping it instead of the first occurrence (parent "a", part of the a/b
    // cycle) used to strand "b" with no resolvable parent and crash `findCycleBreakSpan`.
    const tree = buildSpanTree([
      span({ spanId: "a", parentSpanId: "b", startMs: 0 }),
      span({ spanId: "b", parentSpanId: "a", startMs: 1 }),
      span({ spanId: "b", parentSpanId: "zz", startMs: 2 }),
    ]);

    const flattened = flattenSpanTree(tree);
    expect(flattened.map(({ span: s }) => s.spanId).sort()).toEqual(["a", "b"]);
    expect(summarizeTrace(flattened).spanCount).toBe(2);
  });

  it("treats a self-parenting span as a root", () => {
    const tree = buildSpanTree([span({ spanId: "self", parentSpanId: "self", startMs: 0 })]);

    expect(ids(tree)).toEqual(["self"]);
    expect(tree[0]!.children).toHaveLength(0);
  });

  it("builds and flattens a 5,000-span trace without pathological slowness", () => {
    const spans: Array<TraceSpanRecord> = [span({ spanId: "root", startMs: 0, endMs: 5000 })];
    for (let i = 1; i < 5000; i++) {
      spans.push(
        span({
          spanId: `span-${i}`,
          parentSpanId:
            `span-${Math.floor(i / 2)}` === "span-0" ? "root" : `span-${Math.floor(i / 2)}`,
          startMs: i,
          endMs: i + 1,
        }),
      );
    }

    const start = performance.now();
    const flattened = flattenSpanTree(buildSpanTree(spans));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(flattened).toHaveLength(5000);
  });

  it("builds, flattens, and summarizes a 10,000-span linear chain without overflowing the stack", () => {
    const spans: Array<TraceSpanRecord> = [span({ spanId: "span-0", startMs: 0, endMs: 1 })];
    for (let i = 1; i < 10_000; i++) {
      spans.push(
        span({
          spanId: `span-${i}`,
          parentSpanId: `span-${i - 1}`,
          startMs: i,
          // Strictly increasing duration makes the deepest span the unambiguous slowest.
          endMs: i + i,
        }),
      );
    }

    const tree = buildSpanTree(spans);
    expect(ids(tree)).toEqual(["span-0"]);

    const flattened = flattenSpanTree(tree);
    expect(flattened).toHaveLength(10_000);
    expect(flattened.map(({ span: s }) => s.spanId)).toEqual(spans.map((s) => s.spanId));
    expect(flattened.map(({ depth }) => depth)).toEqual(spans.map((_, i) => i));

    const summary = summarizeTrace(flattened);
    expect(summary.spanCount).toBe(10_000);
    expect(summary.slowestNonRootSpanId).toBe("span-9999");
  });
});

describe("summarizeTrace", () => {
  it("computes span count, duration, and start from the earliest and latest spans", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 100, endMs: 500 }),
      span({ spanId: "child", parentSpanId: "root", startMs: 150, endMs: 600 }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.spanCount).toBe(2);
    expect(summary.startMs).toBe(100);
    expect(summary.durationMs).toBe(500);
  });

  it("lists error span ids in tree-traversal order, not input array order", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 10 }),
      span({ spanId: "ok-child", parentSpanId: "root", startMs: 2, endMs: 3 }),
      // Declared first but starts later: traversal (children sorted by start) visits
      // "second-error" before "first-error", so input order and traversal order disagree.
      span({ spanId: "first-error", parentSpanId: "root", startMs: 5, endMs: 6, isError: true }),
      span({ spanId: "second-error", parentSpanId: "root", startMs: 1, endMs: 2, isError: true }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.errorSpanIds).toEqual(["second-error", "first-error"]);
  });

  it("picks the error with the earliest start time as firstErrorSpanId, not the one traversal visits first", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 100 }),
      // Traversed first (its own start, 0ms, sorts before "late-branch"'s, 1ms) and depth-first
      // traversal visits its whole subtree — including this deep, later-starting error — before
      // "late-branch" is visited at all.
      span({ spanId: "early-branch", parentSpanId: "root", startMs: 0, endMs: 60 }),
      span({
        spanId: "early-branch-error",
        parentSpanId: "early-branch",
        startMs: 50,
        endMs: 55,
        isError: true,
      }),
      span({ spanId: "late-branch", parentSpanId: "root", startMs: 1, endMs: 5 }),
      span({
        spanId: "late-branch-error",
        parentSpanId: "late-branch",
        startMs: 2,
        endMs: 3,
        isError: true,
      }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.errorSpanIds).toEqual(["early-branch-error", "late-branch-error"]);
    expect(summary.firstErrorSpanId).toBe("late-branch-error");
  });

  it("prefers an error with a reliable start over one without, regardless of traversal order", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 10 }),
      span({
        spanId: "unreliable-error",
        parentSpanId: "root",
        endMs: 1,
        isError: true,
        hasReliableStart: false,
      }),
      span({ spanId: "reliable-error", parentSpanId: "root", startMs: 5, endMs: 6, isError: true }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.firstErrorSpanId).toBe("reliable-error");
  });

  it("picks the slowest non-root span, ignoring the root's own duration", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 1000 }),
      span({ spanId: "fast-child", parentSpanId: "root", startMs: 0, endMs: 10 }),
      span({ spanId: "slow-child", parentSpanId: "root", startMs: 0, endMs: 900 }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.slowestNonRootSpanId).toBe("slow-child");
  });

  it("ranks slowest span by exact sub-millisecond duration, not a millisecond-rounded one", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 0, endMs: 10 }),
      // Both durations round to 1ms, but "actually-slower" is ~400ns longer.
      span({ spanId: "slightly-faster", parentSpanId: "root", startMs: 0, endMs: 1.0001 }),
      span({ spanId: "actually-slower", parentSpanId: "root", startMs: 0, endMs: 1.0005 }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.slowestNonRootSpanId).toBe("actually-slower");
  });

  it("has no slowest non-root span when the trace is a single root with no children", () => {
    const tree = buildSpanTree([span({ spanId: "root", startMs: 0, endMs: 10 })]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.slowestNonRootSpanId).toBeUndefined();
  });

  it("excludes an unreliable start time from the trace-wide origin, but still counts that span", () => {
    const tree = buildSpanTree([
      span({ spanId: "root", startMs: 1_000, endMs: 1_500 }),
      span({ spanId: "normal-child", parentSpanId: "root", startMs: 1_000, endMs: 1_200 }),
      // Simulates a span whose start_time failed to parse: startNs is an arbitrary placeholder
      // (epoch via the default startMs: 0), which must not become the trace's reported origin.
      span({
        spanId: "bad-timestamp-child",
        parentSpanId: "root",
        endMs: 50,
        hasReliableStart: false,
      }),
    ]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.spanCount).toBe(3);
    expect(summary.hasReliableStart).toBe(true);
    expect(summary.startMs).toBe(1_000);
  });

  it("reports no reliable origin when every span's start time is unreliable", () => {
    const tree = buildSpanTree([span({ spanId: "root", endMs: 10, hasReliableStart: false })]);

    const summary = summarizeTrace(flattenSpanTree(tree));
    expect(summary.spanCount).toBe(1);
    expect(summary.hasReliableStart).toBe(false);
  });
});
