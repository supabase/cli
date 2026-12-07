/**
 * A span flattened to the fields the tree builder and renderer need. Start/duration are exact
 * nanoseconds, not derived millisecond numbers, so comparisons and duration ranking stay precise
 * regardless of trace depth or span count.
 */
export interface TraceSpanRecord {
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly label: string;
  readonly startNs: bigint;
  readonly durationNs: bigint;
  readonly isError: boolean;
  /**
   * `false` when `start_time` didn't parse; `startNs` is then an arbitrary placeholder that must
   * not affect the trace-wide origin/end, or one bad timestamp would drag every span's offset.
   */
  readonly hasReliableStart: boolean;
}

export interface TraceSpanNode {
  readonly span: TraceSpanRecord;
  readonly children: ReadonlyArray<TraceSpanNode>;
}

const byStart = (a: TraceSpanRecord, b: TraceSpanRecord): number =>
  a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0;

const byNodeStart = (a: TraceSpanNode, b: TraceSpanNode): number => byStart(a.span, b.span);

interface BuildFrame {
  readonly span: TraceSpanRecord;
  readonly children: ReadonlyArray<TraceSpanRecord>;
  readonly built: Array<TraceSpanNode>;
}

/**
 * Stack-based equivalent of a recursive post-order tree build, so a long parent-child chain
 * can't overflow the call stack.
 */
function buildNodeIterative(
  root: TraceSpanRecord,
  childrenOf: ReadonlyMap<string, ReadonlyArray<TraceSpanRecord>>,
  visited: Set<string>,
): TraceSpanNode {
  const enter = (span: TraceSpanRecord): BuildFrame => {
    visited.add(span.spanId);
    const children = (childrenOf.get(span.spanId) ?? [])
      .filter((child) => !visited.has(child.spanId))
      .slice()
      .sort(byStart);
    return { span, children, built: [] };
  };

  const stack: Array<BuildFrame> = [enter(root)];
  for (;;) {
    const frame = stack[stack.length - 1]!;
    if (frame.built.length < frame.children.length) {
      stack.push(enter(frame.children[frame.built.length]!));
      continue;
    }
    stack.pop();
    const node: TraceSpanNode = { span: frame.span, children: frame.built };
    if (stack.length === 0) return node;
    stack[stack.length - 1]!.built.push(node);
  }
}

/**
 * Walks parent pointers from `start` until it repeats a span (a cycle member, where to break it)
 * or reaches an already-visited span (already resolved by an earlier candidate this sweep).
 */
function findCycleBreakSpan(
  start: TraceSpanRecord,
  byId: ReadonlyMap<string, TraceSpanRecord>,
  visited: ReadonlySet<string>,
): TraceSpanRecord | undefined {
  const seen = new Set<string>();
  let current = start;
  for (;;) {
    if (visited.has(current.spanId)) return undefined;
    if (seen.has(current.spanId)) return current;
    seen.add(current.spanId);
    current = byId.get(current.parentSpanId!)!;
  }
}

/**
 * Builds a span tree from a flat list. A span whose parent is missing, self-referential, or part
 * of a cycle becomes an additional root instead of being dropped — the response can't be trusted
 * to describe a clean tree.
 */
export function buildSpanTree(spans: ReadonlyArray<TraceSpanRecord>): ReadonlyArray<TraceSpanNode> {
  const byId = new Map(spans.map((span) => [span.spanId, span] as const));
  const childrenOf = new Map<string, Array<TraceSpanRecord>>();
  const hasKnownParent = new Set<string>();
  for (const span of spans) {
    if (
      span.parentSpanId !== undefined &&
      span.parentSpanId !== span.spanId &&
      byId.has(span.parentSpanId)
    ) {
      hasKnownParent.add(span.spanId);
      const siblings = childrenOf.get(span.parentSpanId);
      if (siblings) siblings.push(span);
      else childrenOf.set(span.parentSpanId, [span]);
    }
  }

  const visited = new Set<string>();
  const declaredRoots = spans.filter((span) => !hasKnownParent.has(span.spanId)).sort(byStart);
  const roots = declaredRoots.map((span) => buildNodeIterative(span, childrenOf, visited));
  // A span cut off by a pure cycle never gets visited above; surface it instead of dropping it.
  // Re-check `visited` per span, since building one stranded root can visit the rest of its cycle.
  const strandedRoots: Array<TraceSpanNode> = [];
  for (const span of spans.filter((s) => !visited.has(s.spanId)).sort(byStart)) {
    if (visited.has(span.spanId)) continue;
    // Picks one member of this span's cycle as the synthetic root, so a span that merely sorted
    // earlier than its valid ancestor keeps its real parent instead of becoming its own root.
    // The `?? span` fallback only matters if the walk hits an already-visited span unexpectedly.
    const breakSpan = findCycleBreakSpan(span, byId, visited) ?? span;
    if (!visited.has(breakSpan.spanId)) {
      strandedRoots.push(buildNodeIterative(breakSpan, childrenOf, visited));
    }
  }
  return [...roots, ...strandedRoots.sort(byNodeStart)];
}

interface FlattenedSpan {
  readonly span: TraceSpanRecord;
  readonly depth: number;
  readonly isLastChild: boolean;
  readonly ancestorHasMoreSiblings: ReadonlyArray<boolean>;
}

interface PendingSpan {
  readonly node: TraceSpanNode;
  readonly depth: number;
  readonly isLastChild: boolean;
  readonly ancestorHasMoreSiblings: ReadonlyArray<boolean>;
}

/**
 * Depth-first, pre-order flattening of a tree, carrying the layout info the renderer needs.
 * Stack-based (not recursive): a long parent-child chain would otherwise overflow the call stack.
 */
export function flattenSpanTree(nodes: ReadonlyArray<TraceSpanNode>): ReadonlyArray<FlattenedSpan> {
  const out: Array<FlattenedSpan> = [];
  const stack: Array<PendingSpan> = [];
  const pushSiblings = (
    siblings: ReadonlyArray<TraceSpanNode>,
    depth: number,
    ancestorHasMoreSiblings: ReadonlyArray<boolean>,
  ) => {
    for (let index = siblings.length - 1; index >= 0; index--) {
      stack.push({
        node: siblings[index]!,
        depth,
        isLastChild: index === siblings.length - 1,
        ancestorHasMoreSiblings,
      });
    }
  };

  pushSiblings(nodes, 0, []);
  while (stack.length > 0) {
    const { node, depth, isLastChild, ancestorHasMoreSiblings } = stack.pop()!;
    out.push({ span: node.span, depth, isLastChild, ancestorHasMoreSiblings });
    pushSiblings(node.children, depth + 1, [...ancestorHasMoreSiblings, !isLastChild]);
  }
  return out;
}

export interface TraceSummary {
  readonly spanCount: number;
  /** Trace origin, truncated to whole milliseconds; display-only (e.g. the "started …" line). */
  readonly startMs: number;
  /** Trace origin, exact nanoseconds since epoch; use this (not `startMs`) to compute per-span
   * offsets so they stay exact relative to the trace, not doubly-rounded. */
  readonly startNs: bigint;
  /** `false` when no span in the trace had a parseable start_time — `startMs`/`startNs` are then
   * an arbitrary placeholder (epoch), not a real instant. */
  readonly hasReliableStart: boolean;
  readonly durationMs: number;
  readonly errorSpanIds: ReadonlyArray<string>;
  /**
   * The error span with the earliest `startNs`, not the first traversal visits — a shallow error
   * in a later-traversed sibling branch can start before a deeper error in an earlier one. A span
   * without a reliable start never outranks one that has one.
   */
  readonly firstErrorSpanId: string | undefined;
  readonly slowestNonRootSpanId: string | undefined;
}

/** Summarizes a flattened trace: overall span, trace duration, error spans, and the slowest non-root span. */
export function summarizeTrace(flattened: ReadonlyArray<FlattenedSpan>): TraceSummary {
  let startNs: bigint | undefined;
  let endNs: bigint | undefined;
  const errorSpanIds: Array<string> = [];
  let firstErrorSpanId: string | undefined;
  let firstErrorStartNs: bigint | undefined;
  let firstErrorHasReliableStart = false;
  let slowestNonRootSpanId: string | undefined;
  let slowestDurationNs: bigint | undefined;
  for (const { span, depth } of flattened) {
    if (span.hasReliableStart) {
      if (startNs === undefined || span.startNs < startNs) startNs = span.startNs;
      const spanEndNs = span.startNs + span.durationNs;
      if (endNs === undefined || spanEndNs > endNs) endNs = spanEndNs;
    }
    if (span.isError) {
      errorSpanIds.push(span.spanId);
      if (
        firstErrorSpanId === undefined ||
        (span.hasReliableStart &&
          (!firstErrorHasReliableStart || span.startNs < firstErrorStartNs!))
      ) {
        firstErrorSpanId = span.spanId;
        if (span.hasReliableStart) {
          firstErrorStartNs = span.startNs;
          firstErrorHasReliableStart = true;
        }
      }
    }
    if (depth > 0 && (slowestDurationNs === undefined || span.durationNs > slowestDurationNs)) {
      slowestDurationNs = span.durationNs;
      slowestNonRootSpanId = span.spanId;
    }
  }
  // Every span (including one with an unparseable start_time) counts toward spanCount/errors/the
  // slowest span; only the trace-wide origin/end fall back to a placeholder when no span in the
  // trace had a reliable start.
  const resolvedStartNs = startNs ?? 0n;
  const resolvedEndNs = endNs ?? resolvedStartNs;
  return {
    spanCount: flattened.length,
    startMs: Number(resolvedStartNs / 1_000_000n),
    startNs: resolvedStartNs,
    hasReliableStart: startNs !== undefined,
    durationMs: Number(resolvedEndNs - resolvedStartNs) / 1_000_000,
    errorSpanIds,
    firstErrorSpanId,
    slowestNonRootSpanId,
  };
}

interface PendingSummarySpan {
  readonly node: TraceSpanNode;
  readonly depth: number;
}

/**
 * Summarizes a span tree directly, in the same pre-order `flattenSpanTree` uses, without building
 * flattened-span display ancestry (`isLastChild`/`ancestorHasMoreSiblings`) that only the text
 * renderer needs. Stack-based for the same reason as `buildSpanTree`/`flattenSpanTree`.
 */
export function summarizeSpanTree(nodes: ReadonlyArray<TraceSpanNode>): TraceSummary {
  let spanCount = 0;
  let startNs: bigint | undefined;
  let endNs: bigint | undefined;
  const errorSpanIds: Array<string> = [];
  let firstErrorSpanId: string | undefined;
  let firstErrorStartNs: bigint | undefined;
  let firstErrorHasReliableStart = false;
  let slowestNonRootSpanId: string | undefined;
  let slowestDurationNs: bigint | undefined;

  const stack: Array<PendingSummarySpan> = [];
  const pushSiblings = (siblings: ReadonlyArray<TraceSpanNode>, depth: number) => {
    for (let index = siblings.length - 1; index >= 0; index--) {
      stack.push({ node: siblings[index]!, depth });
    }
  };

  pushSiblings(nodes, 0);
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    const { span } = node;
    spanCount++;
    if (span.hasReliableStart) {
      if (startNs === undefined || span.startNs < startNs) startNs = span.startNs;
      const spanEndNs = span.startNs + span.durationNs;
      if (endNs === undefined || spanEndNs > endNs) endNs = spanEndNs;
    }
    if (span.isError) {
      errorSpanIds.push(span.spanId);
      if (
        firstErrorSpanId === undefined ||
        (span.hasReliableStart &&
          (!firstErrorHasReliableStart || span.startNs < firstErrorStartNs!))
      ) {
        firstErrorSpanId = span.spanId;
        if (span.hasReliableStart) {
          firstErrorStartNs = span.startNs;
          firstErrorHasReliableStart = true;
        }
      }
    }
    if (depth > 0 && (slowestDurationNs === undefined || span.durationNs > slowestDurationNs)) {
      slowestDurationNs = span.durationNs;
      slowestNonRootSpanId = span.spanId;
    }
    pushSiblings(node.children, depth + 1);
  }

  const resolvedStartNs = startNs ?? 0n;
  const resolvedEndNs = endNs ?? resolvedStartNs;
  return {
    spanCount,
    startMs: Number(resolvedStartNs / 1_000_000n),
    startNs: resolvedStartNs,
    hasReliableStart: startNs !== undefined,
    durationMs: Number(resolvedEndNs - resolvedStartNs) / 1_000_000,
    errorSpanIds,
    firstErrorSpanId,
    slowestNonRootSpanId,
  };
}
