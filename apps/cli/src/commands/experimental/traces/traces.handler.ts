import type { V2GetTraceOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApiFactory } from "../../../auth/command-platform-api-factory.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { Tty } from "../../../shared/runtime/tty.service.ts";
import { supportsColor } from "../../../command-internal/colors.ts";
import { unsupportedOutputFlagMessage } from "../../../command-internal/output-formats.ts";
import {
  TracesInvalidTraceIdError,
  TracesMissingTraceIdError,
  TracesNetworkError,
  TracesNotFoundError,
  TracesOutputFlagUnsupportedError,
  TracesUnexpectedStatusError,
} from "./traces.errors.ts";
import { renderTrace, type TraceRenderInput } from "./traces.render.ts";
import {
  buildSpanTree,
  dedupeByKey,
  flattenSpanTree,
  summarizeTrace,
  type TraceSpanRecord,
} from "./traces.tree.ts";
import { parseIsoTimestampNs } from "./traces.time.ts";
import type { TracesFlags } from "./traces.command.ts";

type TraceSpansResponse = typeof V2GetTraceOutput.Type;
type TraceSpanResource = TraceSpansResponse["data"][number];

/** Matches the generated client's `v2-get-trace` input schema: a W3C Trace Context id. */
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;

const mapTracesError = mapHttpError({
  networkError: TracesNetworkError,
  statusError: TracesUnexpectedStatusError,
  networkMessage: (cause) => `failed to retrieve trace: ${cause}`,
  statusMessage: (status, body) =>
    status === 404 ? "project not found" : `failed to retrieve trace; received: ${body}`,
});

function toRenderSpan(resource: TraceSpanResource): TraceRenderInput["spans"][number] {
  const { attributes } = resource;
  const startNs = parseIsoTimestampNs(attributes.start_time);
  return {
    spanId: resource.id,
    parentSpanId: attributes.parent_span_id ?? undefined,
    name: attributes.span_name,
    serviceName: attributes.service_name,
    // An unparseable start_time falls back to a placeholder for tree position only; it must not
    // reach the trace-wide origin/end (see TraceSpanRecord.hasReliableStart).
    startNs: startNs ?? 0n,
    hasReliableStart: startNs !== undefined,
    durationNs: BigInt(Math.round(attributes.duration_ns)),
    isError: attributes.status_code.toLowerCase() === "error",
  };
}

function toTreeRecord(span: TraceRenderInput["spans"][number]): TraceSpanRecord {
  return {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    label: span.name,
    startNs: span.startNs,
    hasReliableStart: span.hasReliableStart,
    durationNs: span.durationNs,
    isError: span.isError,
  };
}

export const tracesGet = Effect.fn("Traces.get")(function* (flags: TracesFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const tty = yield* Tty;
  // Yielded here only to read the service out of context — no credential resolution happens
  // until `apiFactory.make` is forced below, after `--trace-id` is validated.
  const apiFactory = yield* CommandPlatformApiFactory;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  if (Option.isSome(outputFlag)) {
    return yield* new TracesOutputFlagUnsupportedError({
      message: unsupportedOutputFlagMessage("traces"),
    });
  }

  if (Option.isNone(flags.traceId)) {
    return yield* new TracesMissingTraceIdError();
  }
  // Lowercased before validating: some tools display trace ids in uppercase, and the endpoint's
  // own format (32 lowercase hex characters) is otherwise case-sensitive for no real reason.
  const traceId = flags.traceId.value.toLowerCase();
  if (!TRACE_ID_PATTERN.test(traceId)) {
    return yield* new TracesInvalidTraceIdError();
  }

  yield* Effect.gen(function* () {
    const ref = yield* resolveProjectTarget(flags);

    yield* Effect.gen(function* () {
      const fetching =
        output.format === "text" ? yield* output.task("Fetching trace...") : undefined;
      const api = yield* apiFactory.make.pipe(
        Effect.tapError(() => fetching?.fail() ?? Effect.void),
      );
      const response = yield* api.v2.getTrace({ ref, trace_id: traceId }).pipe(
        Effect.tapError(() => fetching?.fail() ?? Effect.void),
        Effect.catch(mapTracesError),
      );
      yield* fetching?.clear ?? Effect.void;

      if (response.data.length === 0) {
        return yield* new TracesNotFoundError();
      }

      // Deduped once, up front: "at least once" ingestion can redeliver a span, and every
      // downstream consumer (JSON `spans`, `span_count`, the tree, the text renderer) must agree
      // on the same span list, or JSON's own fields disagree on how many spans the trace has.
      const spans = dedupeByKey(response.data, (span) => span.id);
      const renderSpans = spans.map(toRenderSpan);

      if (output.format === "json" || output.format === "stream-json") {
        const summary = summarizeTrace(
          flattenSpanTree(buildSpanTree(renderSpans.map(toTreeRecord))),
        );
        yield* output.success("", {
          trace_id: traceId,
          spans,
          partial: response.meta.partial,
          duration_ms: summary.durationMs,
          span_count: summary.spanCount,
          error_span_ids: summary.errorSpanIds,
          slowest_span_id: summary.slowestNonRootSpanId,
        });
        return;
      }

      yield* output.raw(
        renderTrace(
          { traceId, spans: renderSpans },
          {
            interactive: tty.stdoutIsTty,
            color: supportsColor({ hasColors: () => tty.stdoutIsTty }),
            terminalWidth: tty.stdoutColumns,
          },
        ),
      );
    }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
