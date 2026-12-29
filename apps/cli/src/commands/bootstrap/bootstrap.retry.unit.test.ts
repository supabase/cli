import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Pull, Schedule } from "effect";

import { mockOutput } from "../../../tests/helpers/mocks.ts";
import { bootstrapBackoff, bootstrapRetrySchedule } from "./bootstrap.retry.ts";
import { Output } from "../../shared/output/output.service.ts";

// Drives the schedule's step function directly (no real sleeping): each call returns the next
// delay, and an artificial `now` advances by that delay.
const collectDelays = (maxAttempts: number) =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(bootstrapBackoff);
    const delays: Array<number> = [];
    let now = 0;
    for (let i = 0; i < maxAttempts; i++) {
      const output = yield* step(now, undefined).pipe(
        Pull.catchDone(() => Effect.die("unexpected schedule completion")),
      );
      const ms = Duration.toMillis(output[1]);
      delays.push(ms);
      now += ms;
    }
    return delays;
  });

describe("bootstrapBackoff", () => {
  it.effect("caps each delay at the 60s max interval (plus 50% jitter)", () =>
    Effect.gen(function* () {
      const delays = yield* collectDelays(40);
      for (const ms of delays) {
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(90_000);
      }
    }),
  );

  it.effect("jitters the 3s initial interval into [1.5s, 4.5s]", () =>
    Effect.gen(function* () {
      const delays = yield* collectDelays(1);
      expect(delays[0]).toBeGreaterThanOrEqual(1_500);
      expect(delays[0]).toBeLessThanOrEqual(4_500);
    }),
  );

  it.effect("counts the terminal failure at the 15m limit and prints no terminal notice", () =>
    Effect.gen(function* () {
      const out = mockOutput({ format: "text" });
      yield* Effect.useSpan("bootstrap.pushMigrations", (span) =>
        Effect.gen(function* () {
          const output = yield* Output;
          const step = yield* Schedule.toStep(
            bootstrapRetrySchedule({ schedule: bootstrapBackoff, debug: true, output, span }),
          );
          yield* step(0, BOOM).pipe(
            Pull.catchDone(() => Effect.die("unexpected first completion")),
          );
          const terminal = yield* step(900_001, BOOM).pipe(
            Effect.as(false),
            Pull.catchDone(() => Effect.succeed(true)),
          );
          expect(terminal).toBe(true);
          expect(span.attributes.get("retry.failure_count")).toBe(2);
        }).pipe(Effect.withSpan("DbPush.run"), Effect.withParentSpan(span)),
      ).pipe(Effect.provide(out.layer));
      expect(out.stderrText).toContain("Retry (1/8): ");
      expect(out.stderrText).not.toContain("Retry (2/8): ");
    }),
  );
});

const BOOM = new Error("boom");

// Always-failing effect retried 8 times (9 attempts) to exercise the notify routing.
const runNotify = (opts: { debug: boolean; error?: unknown }) => {
  const out = mockOutput({ format: "text" });
  return Effect.gen(function* () {
    const output = yield* Output;
    const schedule = bootstrapRetrySchedule({
      schedule: Schedule.forever,
      debug: opts.debug,
      output,
    });
    yield* Effect.fail(opts.error ?? BOOM).pipe(Effect.retry(schedule), Effect.exit);
    return out;
  }).pipe(Effect.provide(out.layer));
};

describe("bootstrapRetrySchedule", () => {
  it.effect("routes failures 1-2 to the debug logger (suppressed without --debug)", () =>
    Effect.gen(function* () {
      const out = yield* runNotify({ debug: false });
      expect(out.stderrText).not.toContain("Retry (1/8): ");
      expect(out.stderrText).not.toContain("Retry (2/8): ");
      expect(out.stderrText).toContain("boom\nRetry (3/8): ");
      expect(out.stderrText).toContain("Retry (8/8): ");
    }),
  );

  it.effect("prints every notice to stderr under --debug", () =>
    Effect.gen(function* () {
      const out = yield* runNotify({ debug: true });
      expect(out.stderrText).toContain("boom\nRetry (1/8): ");
      expect(out.stderrText).toContain("Retry (2/8): ");
      expect(out.stderrText).toContain("Retry (8/8): ");
    }),
  );

  it.effect("emits no notice on the final exhausted attempt", () =>
    Effect.gen(function* () {
      const out = yield* runNotify({ debug: true });
      expect(out.stderrText).not.toContain("Retry (9/8): ");
    }),
  );

  it.effect("stringifies a non-Error failure value", () =>
    Effect.gen(function* () {
      const out = yield* runNotify({
        debug: true,
        error: "plain string failure",
      });
      expect(out.stderrText).toContain("plain string failure\nRetry (1/8): ");
    }),
  );

  it.effect("falls back to String() when the failure has a non-string message", () =>
    Effect.gen(function* () {
      const out = yield* runNotify({ debug: true, error: { message: 123 } });
      expect(out.stderrText).toContain("[object Object]\nRetry (1/8): ");
    }),
  );
});
