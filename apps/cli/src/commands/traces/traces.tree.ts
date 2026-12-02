/** A span flattened to the fields the tree builder and renderer need. */
export interface TraceSpanRecord {
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly isError: boolean;
}

export interface TraceSpanNode {
  readonly span: TraceSpanRecord;
  readonly children: ReadonlyArray<TraceSpanNode>;
}

const byStart = (a: TraceSpanRecord, b: TraceSpanRecord): number => a.startMs - b.startMs;

interface BuildFrame {
  readonly span: TraceSpanRecord;
  readonly children: ReadonlyArray<TraceSpanRecord>;
  readonly built: Array<TraceSpanNode>;
}

/**
 * Stack-based equivalent of a recursive post-order tree build: entering a span marks it visited
 * and filters its already-filtered-at-entry children exactly as the recursive version did, but
 * frames live on an explicit array instead of the call stack, so a long parent-child chain can't
 * overflow it.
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
  // A span cut off by a pure cycle never gets visited above; surface it rather than dropping it.
  // Building one stranded root can visit the rest of its cycle, so re-check `visited` per span
  // instead of mapping the whole candidate list up front.
  const strandedRoots: Array<TraceSpanNode> = [];
  for (const span of spans.filter((s) => !visited.has(s.spanId)).sort(byStart)) {
    if (!visited.has(span.spanId))
      strandedRoots.push(buildNodeIterative(span, childrenOf, visited));
  }
  return [...roots, ...strandedRoots];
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
  readonly startMs: number;
  readonly durationMs: number;
  readonly errorSpanIds: ReadonlyArray<string>;
  readonly slowestNonRootSpanId: string | undefined;
}

/** Summarizes a flattened trace: overall span, trace duration, error spans, and the slowest non-root span. */
export function summarizeTrace(flattened: ReadonlyArray<FlattenedSpan>): TraceSummary {
  if (flattened.length === 0) {
    return {
      spanCount: 0,
      startMs: 0,
      durationMs: 0,
      errorSpanIds: [],
      slowestNonRootSpanId: undefined,
    };
  }
  let startMs = Infinity;
  let endMs = -Infinity;
  const errorSpanIds: Array<string> = [];
  let slowestNonRootSpanId: string | undefined;
  let slowestDuration = -Infinity;
  for (const { span, depth } of flattened) {
    if (span.startMs < startMs) startMs = span.startMs;
    if (span.endMs > endMs) endMs = span.endMs;
    if (span.isError) errorSpanIds.push(span.spanId);
    if (depth > 0) {
      const duration = span.endMs - span.startMs;
      if (duration > slowestDuration) {
        slowestDuration = duration;
        slowestNonRootSpanId = span.spanId;
      }
    }
  }
  return {
    spanCount: flattened.length,
    startMs,
    durationMs: endMs - startMs,
    errorSpanIds,
    slowestNonRootSpanId,
  };
}

interface PendingSummarySpan {
  readonly node: TraceSpanNode;
  readonly depth: number;
}

const EMPTY_SUMMARY: TraceSummary = {
  spanCount: 0,
  startMs: 0,
  durationMs: 0,
  errorSpanIds: [],
  slowestNonRootSpanId: undefined,
};

/**
 * Summarizes a span tree directly, in the same pre-order `flattenSpanTree` uses, without building
 * flattened-span display ancestry (`isLastChild`/`ancestorHasMoreSiblings`) that only the text
 * renderer needs. Stack-based for the same reason as `buildSpanTree`/`flattenSpanTree`.
 */
export function summarizeSpanTree(nodes: ReadonlyArray<TraceSpanNode>): TraceSummary {
  let spanCount = 0;
  let startMs = Infinity;
  let endMs = -Infinity;
  const errorSpanIds: Array<string> = [];
  let slowestNonRootSpanId: string | undefined;
  let slowestDuration = -Infinity;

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
    if (span.startMs < startMs) startMs = span.startMs;
    if (span.endMs > endMs) endMs = span.endMs;
    if (span.isError) errorSpanIds.push(span.spanId);
    if (depth > 0) {
      const duration = span.endMs - span.startMs;
      if (duration > slowestDuration) {
        slowestDuration = duration;
        slowestNonRootSpanId = span.spanId;
      }
    }
    pushSiblings(node.children, depth + 1);
  }

  if (spanCount === 0) return EMPTY_SUMMARY;
  return { spanCount, startMs, durationMs: endMs - startMs, errorSpanIds, slowestNonRootSpanId };
}
