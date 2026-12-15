import { Duration, Effect, Random, Schedule } from "effect";

import type { Output } from "../../shared/output/output.service.ts";

/** 8 retries (9 total attempts). */
const BOOTSTRAP_MAX_RETRIES = 8;

const MAX_INTERVAL = Duration.seconds(60);

/**
 * Backoff for API keys, health checks and the initial push connection:
 *
 *  - 3s initial interval, multiplier `1.5`
 *  - Capped at 60s before jitter is applied, so an individual delay can reach ~90s
 *  - Jittered into `[0.5x, 1.5x]` of the (possibly capped) interval
 *  - Bounded to 15 minutes total elapsed time, though the 8-retry cap always trips first
 */
export const bootstrapBackoff = Schedule.exponential("3 seconds", 1.5).pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, MAX_INTERVAL))),
  Schedule.modifyDelay(({ duration }) =>
    Random.next.pipe(
      Effect.map((random) => Duration.millis(Duration.toMillis(duration) * (0.5 + random))),
    ),
  ),
  Schedule.upTo({ duration: "15 minutes" }),
);

// Each retry driver starts its own attempt count. Count the terminal failure too,
// but only print a notice when another attempt will actually run.
export const bootstrapRetrySchedule = <E = unknown>(
  retrySchedule: Schedule.Schedule<unknown, E>,
  debug: boolean,
  output: Output["Service"],
  shouldRetry: (error: E) => boolean = () => true,
) =>
  retrySchedule.pipe(
    Schedule.tap(({ attempt }) => Effect.annotateCurrentSpan("retry.failure_count", attempt)),
    Schedule.upTo({ times: BOOTSTRAP_MAX_RETRIES }),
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

function stringifyError(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    if (typeof error.message === "string") return error.message;
  }
  return String(error);
}
