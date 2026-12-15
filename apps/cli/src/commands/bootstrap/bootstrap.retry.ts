import { Duration, Effect, Random, Schedule, type Tracer } from "effect";

import type { Output } from "../../shared/output/output.service.ts";

/** 8 retries (9 total attempts). */
const BOOTSTRAP_MAX_RETRIES = 8;

const MAX_INTERVAL = Duration.seconds(60);

// Cap the exponential delay before jitter, so the longest wait is 90 seconds.
export const bootstrapBackoff = Schedule.exponential("3 seconds", 1.5).pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, MAX_INTERVAL))),
  Schedule.modifyDelay(({ duration }) =>
    Random.next.pipe(
      Effect.map((random) => Duration.millis(Duration.toMillis(duration) * (0.5 + random))),
    ),
  ),
);

// Each retry driver starts its own attempt count. Count the terminal failure too,
// but only print a notice when another attempt will actually run.
export const bootstrapRetrySchedule = <E = unknown>(options: {
  readonly schedule: Schedule.Schedule<unknown, E>;
  readonly debug: boolean;
  readonly output: Output["Service"];
  readonly shouldRetry?: (error: E) => boolean;
  readonly span?: Tracer.Span;
}) => {
  const { schedule, debug, output, shouldRetry = () => true, span } = options;
  return schedule.pipe(
    Schedule.tap(({ attempt }) =>
      span === undefined
        ? Effect.annotateCurrentSpan("retry.failure_count", attempt)
        : Effect.sync(() => span.attribute("retry.failure_count", attempt)),
    ),
    Schedule.upTo({ times: BOOTSTRAP_MAX_RETRIES, duration: "15 minutes" }),
    Schedule.while(({ input }) => shouldRetry(input)),
    Schedule.tap(({ input, attempt }) =>
      !debug && attempt <= 2
        ? Effect.void
        : output.raw(
            `${stringifyError(input)}\nRetry (${attempt}/${BOOTSTRAP_MAX_RETRIES}): `,
            "stderr",
          ),
    ),
  );
};

function stringifyError(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    if (typeof error.message === "string") return error.message;
  }
  return String(error);
}
