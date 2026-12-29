import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Ref, Sink, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import { CONTAINER_CLI_CONCURRENCY } from "../container-cli.ts";
import { ImagePrepullError, ensureImagesCached } from "./image-prepull.ts";

/** Per-call variant of `docker-lifecycle.unit.test.ts`'s `mockSpawner`, so each argv can respond differently. */
function mockSpawner(
  handler: (args: ReadonlyArray<string>) => { exitCode: number; stdout?: string; stderr?: string },
) {
  const encoder = new TextEncoder();
  const spawned: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
      spawned.push(args);
      const result = handler(args);

      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(result.exitCode));

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.fromIterable(
          result.stdout !== undefined ? [encoder.encode(result.stdout)] : [],
        ),
        stderr: Stream.fromIterable(
          result.stderr !== undefined ? [encoder.encode(result.stderr)] : [],
        ),
        all: Stream.empty,
        exitCode: Deferred.await(exitDeferred),
        exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
          _tag: "Exited" as const,
          code,
        })),
        isRunning: Effect.succeed(false),
        stdin: Sink.drain,
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  return {
    spawner,
    get spawned() {
      return spawned;
    },
  };
}

const backoffClockLimitSeconds = 120;

/** Steps `TestClock` a second at a time through the pull backoff until `fiber` settles. */
const joinAdvancingClock = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (
      let second = 0;
      second < backoffClockLimitSeconds && fiber.pollUnsafe() === undefined;
      second++
    ) {
      yield* TestClock.adjust("1 seconds");
    }
    if (fiber.pollUnsafe() === undefined) {
      return yield* Effect.die(
        `fiber still pending after ${backoffClockLimitSeconds} virtual seconds of pull backoff`,
      );
    }
    return yield* Fiber.join(fiber);
  });

describe("ensureImagesCached", () => {
  it.live("dedupes images before resolving, returning original ref -> resolved URL", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "image" && args[1] === "inspect") {
        const image = args[2];
        const cached =
          image === "public.ecr.aws/supabase/postgres:15" ||
          image === "public.ecr.aws/supabase/kong:3";
        // This stderr text is what `hasLocalImage` treats as a confirmed cache miss.
        return cached
          ? { exitCode: 0 }
          : { exitCode: 1, stderr: `Error response from daemon: No such image: ${image}` };
      }
      return { exitCode: 1 };
    });

    return ensureImagesCached(mock.spawner, [
      "supabase/postgres:15",
      "supabase/kong:3",
      "supabase/postgres:15",
    ]).pipe(
      Effect.map((resolved) => {
        expect(resolved).toEqual(
          new Map([
            ["supabase/postgres:15", "public.ecr.aws/supabase/postgres:15"],
            ["supabase/kong:3", "public.ecr.aws/supabase/kong:3"],
          ]),
        );
        const inspectCalls = mock.spawned.filter(
          (call) => call[0] === "image" && call[1] === "inspect",
        );
        expect(inspectCalls).toHaveLength(2);
      }),
    );
  });

  it.live("resolves images concurrently, at most CONTAINER_CLI_CONCURRENCY at a time", () =>
    Effect.gen(function* () {
      const inFlight = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const capReached = yield* Deferred.make<void>();

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
          if (args[0] === "image" && args[1] === "inspect") {
            const count = yield* Ref.updateAndGet(inFlight, (n) => n + 1);
            yield* Ref.update(peak, (n) => Math.max(n, count));
            if (count === CONTAINER_CLI_CONCURRENCY) yield* Deferred.succeed(capReached, undefined);
            yield* Deferred.await(capReached);
            /* Yield before decrementing so an unbounded fan-out exceeds the cap. */
            yield* Effect.yieldNow;
            yield* Ref.update(inFlight, (n) => n - 1);
          }
          const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exitDeferred),
            exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
              _tag: "Exited" as const,
              code,
            })),
            isRunning: Effect.succeed(false),
            stdin: Sink.drain,
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const images = Array.from(
        { length: CONTAINER_CLI_CONCURRENCY + 4 },
        (_, index) => `supabase/image-${index}:1`,
      );
      const resolved = yield* ensureImagesCached(spawner, images);
      expect(resolved.size).toBe(images.length);
      expect(yield* Ref.get(peak)).toBe(CONTAINER_CLI_CONCURRENCY);
    }),
  );

  it.effect("aggregates every failed image's message into one combined error", () =>
    Effect.gen(function* () {
      const mock = mockSpawner((args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          return {
            exitCode: 1,
            stderr: `Error response from daemon: No such image: ${args[2]}`,
          };
        }
        if (args[0] === "pull") return { exitCode: 1, stderr: `no such image: ${args[1]}\n` };
        return { exitCode: 1 };
      });

      const fiber = yield* ensureImagesCached(mock.spawner, ["supabase/a:1", "supabase/b:1"]).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const error = yield* joinAdvancingClock(fiber).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImagePrepullError);
      expect(error.message).toContain("supabase/a:1");
      expect(error.message).toContain("supabase/b:1");
    }),
  );

  it.effect(
    "appends the install hint once when a failure indicates the daemon is unreachable",
    () =>
      Effect.gen(function* () {
        const mock = mockSpawner((args) => {
          if (args[0] === "image" && args[1] === "inspect") {
            return {
              exitCode: 1,
              stderr: `Error response from daemon: No such image: ${args[2]}`,
            };
          }
          if (args[0] === "pull") {
            return {
              exitCode: 1,
              stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
            };
          }
          return { exitCode: 1 };
        });

        const fiber = yield* ensureImagesCached(mock.spawner, ["supabase/a:1"]).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const error = yield* joinAdvancingClock(fiber).pipe(Effect.flip);

        expect(error.message).toContain("Docker Desktop is a prerequisite for local development");
      }),
  );

  it.live("resolves an empty map for an empty image list without spawning anything", () => {
    const mock = mockSpawner(() => ({ exitCode: 0 }));
    return ensureImagesCached(mock.spawner, []).pipe(
      Effect.map((resolved) => {
        expect(resolved.size).toBe(0);
        expect(mock.spawned).toHaveLength(0);
      }),
    );
  });
});
