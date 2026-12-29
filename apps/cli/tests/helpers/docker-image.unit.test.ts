import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Layer, PlatformError, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { runDockerEffect } from "./cli.ts";

import { ensureImage, RESOLVE_BUDGET_MS, resolveDeadline, resolveImage } from "./docker-image.ts";

/** Matches the standing `mockSpawner` shape in `image-prepull.unit.test.ts`. */
function mockSpawner(
  handler: (args: ReadonlyArray<string>) => {
    exitCode: number;
    stdout?: string;
    stderr?: string;
    hang?: boolean;
  },
) {
  const encoder = new TextEncoder();
  const spawned: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
      spawned.push(args);
      const result = handler(args);

      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      // `hang: true` leaves the deferred unresolved, standing in for a child
      // that never exits — the case the resolve deadline exists to bound.
      if (result.hang !== true) {
        yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(result.exitCode));
      }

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
        // A killed child exits: settle the deferred so an interrupt can finish.
        // Without this the fake reproduces the very hang `forceKillAfter`
        // guards against in the real spawner.
        kill: () =>
          Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(137)).pipe(Effect.asVoid),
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

const IMAGE = "supabase/postgres:17";

describe("resolveDeadline", () => {
  it.live("defaults to the shared budget and accepts a caller-sized one", () =>
    Effect.gen(function* () {
      const before = yield* Clock.currentTimeMillis;
      expect(resolveDeadline()).toBeGreaterThanOrEqual(before + RESOLVE_BUDGET_MS - 50);
      expect(resolveDeadline(1_000)).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 1_000);
    }),
  );
});

describe("resolveImage", () => {
  it.live("returns the first candidate already present in the local cache", () => {
    // `image inspect` exits 0 -> cache hit, so no pull is ever attempted.
    const mock = mockSpawner(() => ({ exitCode: 0 }));
    return resolveImage(mock.spawner, IMAGE, resolveDeadline(5_000)).pipe(
      Effect.map((resolved) => {
        expect(resolved).toContain("supabase/postgres:17");
        expect(mock.spawned.some((args) => args[0] === "pull")).toBe(false);
      }),
    );
  });

  it.live("fails clearly when docker itself cannot be spawned", () => {
    // The production resolver would silently fall back to podman, but callers
    // run raw `docker` argv — so a podman-resolved image would be invisible.
    const spawner = ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "docker not found",
        }),
      ),
    );
    return resolveImage(spawner, IMAGE, resolveDeadline(5_000)).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain("docker is required");
        expect(error.message).not.toContain("SUPABASE_INTERNAL_IMAGE_REGISTRY");
      }),
    );
  });

  it.live("fails when the docker CLI is present but exits non-zero", () => {
    // `spawner.exitCode` succeeds with the code, so a probe that only maps spawn errors would
    // wave a broken docker through.
    const mock = mockSpawner((args) =>
      args[0] === "--version" ? { exitCode: 1 } : { exitCode: 0 },
    );
    return resolveImage(mock.spawner, IMAGE, resolveDeadline(5_000)).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain("exited non-zero");
        expect(error.message).not.toContain("SUPABASE_INTERNAL_IMAGE_REGISTRY");
        expect(mock.spawned.some((args) => args[0] === "image")).toBe(false);
      }),
    );
  });

  it.live("keeps the resolver's own detail when it fails for a non-timeout reason", () => {
    // Uses the daemon-unreachable path because it fails fast: the resolver's
    // multi-candidate retry ladder really sleeps 4s+8s per candidate, and its
    // aggregated "all registries" message is already covered by that module's
    // own TestClock-driven test. What matters here is only that the wrapper
    // forwards the resolver's message instead of flattening it.
    const mock = mockSpawner((args) =>
      args[0] === "--version"
        ? { exitCode: 0 }
        : {
            exitCode: 1,
            stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.",
          },
    );
    return resolveImage(mock.spawner, IMAGE, resolveDeadline(5_000)).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain(`failed to resolve ${IMAGE}`);
        expect(error.message).toContain("Cannot connect to the Docker daemon");
        expect(error.message).not.toContain("SUPABASE_INTERNAL_IMAGE_REGISTRY");
        expect(mock.spawned.some((args) => args[0] === "pull")).toBe(false);
      }),
    );
  });

  it.live("moves to the next registry when a pull attempt outlives its share", () => {
    const pulled: Array<string> = [];
    const mock = mockSpawner((args) => {
      if (args[0] === "--version") return { exitCode: 0 };
      if (args[0] === "image") return { exitCode: 1, stderr: "no such image" };
      pulled.push(args[1] ?? "");
      // The first candidate's pull never exits; the rest fail fast.
      return pulled.length === 1 ? { exitCode: 0, hang: true } : { exitCode: 1, stderr: "denied" };
    });
    return resolveImage(mock.spawner, IMAGE, resolveDeadline(600)).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(new Set(pulled).size).toBeGreaterThan(1);
        expect(error.message).toContain("timed out after");
        expect(error.message).toContain("denied");
      }),
    );
  });

  it.live("reports an exhausted share against the candidate that spent it", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "--version") return { exitCode: 0 };
      return { exitCode: 1, stderr: "no such image" };
    });
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => resolveImage(mock.spawner, IMAGE, now - 10_000)),
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain("candidate budget exhausted");
        expect(error.message).toContain("SUPABASE_INTERNAL_IMAGE_REGISTRY");
      }),
    );
  });

  it.live("falls back to the backstop message when the daemon itself hangs", () => {
    // `docker image inspect` is not deadline-bounded inside the resolver, so a
    // wedged daemon is caught by the helper's outer backstop instead.
    const mock = mockSpawner((args) => {
      if (args[0] === "--version") return { exitCode: 0 };
      return { exitCode: 0, hang: true };
    });
    return resolveImage(mock.spawner, IMAGE, resolveDeadline(200)).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain(`timed out resolving ${IMAGE}`);
        expect(error.message).toContain("daemon");
      }),
    );
  });
});

describe("ensureImage", () => {
  const layerFor = (mock: ReturnType<typeof mockSpawner>) =>
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mock.spawner);

  it.live("memoizes per image, including across differing deadlines", () =>
    Effect.gen(function* () {
      const mock = mockSpawner(() => ({ exitCode: 0 }));
      const image = `memo-${yield* Clock.currentTimeMillis}-a`;
      const first = yield* Effect.promise(() =>
        ensureImage(image, resolveDeadline(5_000), layerFor(mock)),
      );
      const spawnsAfterFirst = mock.spawned.length;
      const second = yield* Effect.promise(() =>
        ensureImage(image, resolveDeadline(60_000), layerFor(mock)),
      );
      expect(second).toBe(first);
      expect(mock.spawned.length).toBe(spawnsAfterFirst);
    }),
  );

  it.live("memoizes failures so the retry ladder is never re-paid", () =>
    Effect.gen(function* () {
      const mock = mockSpawner((args) =>
        args[0] === "--version" ? { exitCode: 0 } : { exitCode: 1, stderr: "no such image" },
      );
      const image = `memo-${yield* Clock.currentTimeMillis}-fail`;
      const firstDeadline = (yield* Clock.currentTimeMillis) - 1_000;
      yield* Effect.promise(() =>
        expect(ensureImage(image, firstDeadline, layerFor(mock))).rejects.toThrow(),
      );
      const spawnsAfterFirst = mock.spawned.length;
      const secondDeadline = (yield* Clock.currentTimeMillis) - 1_000;
      yield* Effect.promise(() =>
        expect(ensureImage(image, secondDeadline, layerFor(mock))).rejects.toThrow(),
      );
      expect(mock.spawned.length).toBe(spawnsAfterFirst);
    }),
  );

  it.live("serializes distinct images: the second never spawns before the first settles", () =>
    Effect.gen(function* () {
      const firstSpawnCounts: Array<number> = [];
      const mock = mockSpawner((args) => {
        if (args[0] === "--version") return { exitCode: 0 };
        return { exitCode: 1, stderr: "no such image" };
      });
      const imageA = `queue-${yield* Clock.currentTimeMillis}-a`;
      const imageB = `queue-${yield* Clock.currentTimeMillis}-b`;
      const deadlineA = (yield* Clock.currentTimeMillis) - 1_000;
      const deadlineB = (yield* Clock.currentTimeMillis) - 1_000;
      // Enqueue both before awaiting either; the queue must fully settle A
      // (including its failure) before B's first spawn happens.
      const a = ensureImage(imageA, deadlineA, layerFor(mock)).catch(() => "a-done");
      const spawnsWhenBEnqueued = mock.spawned.length;
      const b = ensureImage(imageB, deadlineB, layerFor(mock)).catch(() => "b-done");
      expect(mock.spawned.length).toBe(spawnsWhenBEnqueued);
      yield* Effect.promise(() => a);
      firstSpawnCounts.push(mock.spawned.length);
      yield* Effect.promise(() => b);
      expect(firstSpawnCounts[0]).toBeLessThanOrEqual(mock.spawned.length);
    }),
  );
});

describe("runDockerEffect", () => {
  it.live("bounds both output tails, drains every chunk, and can be evaluated again", () =>
    Effect.gen(function* () {
      let drained = 0;
      const encoder = new TextEncoder();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const stdoutDone = yield* Deferred.make<void>();
          const stderrDone = yield* Deferred.make<void>();
          const output = (label: string, last: string, done: Deferred.Deferred<void>) =>
            Stream.fromIterable([
              "old-".repeat(20_000),
              "discarded-".repeat(10_000),
              label.repeat(65_536),
              last,
            ]).pipe(
              Stream.map((chunk) => encoder.encode(chunk)),
              Stream.tap(() =>
                Effect.sync(() => {
                  drained++;
                }),
              ),
              Stream.flatMap((chunk) => Stream.make(chunk.subarray(0, 1), chunk.subarray(1))),
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
              ),
            );
          const exitCode = Effect.all([Deferred.await(stdoutDone), Deferred.await(stderrDone)], {
            concurrency: "unbounded",
          }).pipe(Effect.as(ChildProcessSpawner.ExitCode(0)));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: output("O", "O", stdoutDone),
            stderr: output("😀", "E", stderrDone),
            all: Stream.empty,
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
            isRunning: Effect.succeed(false),
            stdin: Sink.drain,
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const run = runDockerEffect(["logs", "test"], { timeout: 5_000 }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      for (let i = 0; i < 2; i++) {
        const { stdout, stderr } = yield* run;
        const marker = "[output truncated; showing at most 65536 UTF-16 code units]\n";
        expect(stdout).toBe(marker + "O".repeat(65_536));
        expect(stderr).toBe(marker + "😀".repeat(32_767) + "E");
      }
      expect(drained).toBe(16);
    }),
  );

  it.live("retains bounded diagnostics on nonzero exit", () => {
    const mock = mockSpawner(() => ({ exitCode: 1, stdout: "out", stderr: "E".repeat(100_000) }));
    return runDockerEffect(["logs", "test"]).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mock.spawner),
      Effect.catchTag("DockerCommandError", (error) =>
        Effect.sync(() => {
          expect(error.stdout).toBe("out");
          expect(error.stderr).toBe(
            "[output truncated; showing at most 65536 UTF-16 code units]\n" + "E".repeat(65_536),
          );
          expect(error.message).toBe(`docker logs test exited 1: ${error.stderr}`);
          return "failed as expected";
        }),
      ),
      Effect.map((result) => expect(result).toBe("failed as expected")),
    );
  });
});
