import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, PlatformError, Sink, Stream } from "effect";
import type * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { makeDockerImageResolver } from "./docker-image-resolve.ts";
import { containerRuntimeNotFoundMessage } from "./container-cli.ts";
import { SUGGEST_DOCKER_INSTALL } from "./docker-suggest.ts";
import { DockerRunError } from "./docker-run.errors.ts";

const REGISTRY_ENV = "SUPABASE_INTERNAL_IMAGE_REGISTRY";

function mockSpawner(
  pullResults: ReadonlyArray<{ readonly exitCode: number; readonly stderr?: string }>,
  // Defaults to a confirmed "not found" inspect response so every candidate goes through the
  // pull path; tests covering the fail-fast inspect behavior override this.
  imageInspectResult: { readonly exitCode: number; readonly stderr?: string } = {
    exitCode: 1,
    stderr: "Error response from daemon: No such image: placeholder",
  },
) {
  const pulls: Array<string> = [];
  const imageInspectOptions: Array<ChildProcess.CommandOptions> = [];
  const pullOptions: Array<ChildProcess.CommandOptions> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];

      if (args[0] === "image" && args[1] === "inspect") {
        if (command._tag === "StandardCommand") imageInspectOptions.push(command.options);
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        yield* Deferred.succeed(
          exitDeferred,
          ChildProcessSpawner.ExitCode(imageInspectResult.exitCode),
        );
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          stdout: Stream.empty,
          stderr:
            imageInspectResult.stderr !== undefined
              ? Stream.fromIterable([new TextEncoder().encode(imageInspectResult.stderr)])
              : Stream.empty,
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
      }

      const result = pulls.length < pullResults.length ? pullResults[pulls.length] : undefined;
      if (command._tag === "StandardCommand") pullOptions.push(command.options);
      pulls.push(args[1] ?? "");
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(result?.exitCode ?? 1));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.empty,
        stderr:
          result?.stderr !== undefined
            ? Stream.fromIterable([new TextEncoder().encode(result.stderr)])
            : Stream.empty,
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
    get pulls() {
      return pulls;
    },
    get imageInspectOptions() {
      return imageInspectOptions;
    },
    get pullOptions() {
      return pullOptions;
    },
  };
}

/** Joins tee'd `Uint8Array` chunks and the resolver's own `string` writes into one transcript. */
function stderrTranscript(chunks: ReadonlyArray<unknown>): string {
  const decoder = new TextDecoder();
  return chunks
    .map((chunk) => {
      if (typeof chunk === "string") return chunk;
      if (chunk instanceof Uint8Array) return decoder.decode(chunk);
      return "";
    })
    .join("");
}

describe("makeDockerImageResolver", () => {
  it.effect(
    "retries a pull failure unconditionally through messages that wouldn't have matched the old retryable-pattern allowlist, giving up after 3 total attempts",
    () =>
      Effect.gen(function* () {
        const stderrChunks: Array<unknown> = [];
        const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
        globalThis.process.stderr.write = ((chunk: unknown) => {
          stderrChunks.push(chunk);
          return true;
        }) as typeof globalThis.process.stderr.write;

        try {
          const mock = mockSpawner([
            { exitCode: 1, stderr: "no space left on device" },
            { exitCode: 1, stderr: "no space left on device" },
            { exitCode: 1, stderr: "no space left on device" },
          ]);
          // Pins the resolver to a single registry candidate so the assertions below cover
          // exactly one candidate's attempt count.
          const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });
          const fiber = yield* resolve("supabase/postgres:17.6.1.138").pipe(
            Effect.forkChild({ startImmediately: true }),
          );

          yield* TestClock.adjust("4 seconds");
          yield* TestClock.adjust("8 seconds");
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);

          expect(mock.pulls).toHaveLength(3);
          expect(error.message).toContain("no space left on device");
          expect(error.message).toContain("attempt 3");
          expect(error.imageNotFound).toBe(false);
          expect(mock.imageInspectOptions.length).toBeGreaterThan(0);
          for (const options of mock.imageInspectOptions) {
            expect(options).toMatchObject({ stdin: "ignore", stdout: "ignore", stderr: "pipe" });
          }
          const retryBanners = stderrChunks.filter(
            (chunk): chunk is string =>
              typeof chunk === "string" && chunk.startsWith("Retrying after"),
          );
          expect(retryBanners).toEqual([
            "Retrying after 4s: supabase/postgres:17.6.1.138\n",
            "Retrying after 8s: supabase/postgres:17.6.1.138\n",
          ]);
          const transcript = stderrTranscript(stderrChunks);
          expect(transcript).toContain(
            "no space left on device\nRetrying after 4s: supabase/postgres:17.6.1.138\n",
          );
          expect(transcript).not.toContain("deviceRetrying");
        } finally {
          globalThis.process.stderr.write = originalWrite;
        }
      }),
  );

  it.effect(
    "flags the image as not found, without retrying, only when every registry reports the tag missing",
    () =>
      Effect.gen(function* () {
        const missing = {
          exitCode: 1,
          stderr: "Error response from daemon: manifest unknown: Requested image not found",
        };
        // The containerd image store's wording for the same answer.
        const unresolved = {
          exitCode: 1,
          stderr:
            'Error response from daemon: failed to resolve reference "ghcr.io/supabase/postgrest:v17.2-middleware": ghcr.io/supabase/postgrest:v17.2-middleware: not found',
        };
        const allMissing = mockSpawner([missing, unresolved, missing]);
        const error = yield* makeDockerImageResolver(allMissing.spawner)(
          "supabase/postgrest:v17.2-middleware",
        ).pipe(Effect.flip);

        expect(error.imageNotFound).toBe(true);
        expect(allMissing.pulls).toEqual([
          "public.ecr.aws/supabase/postgrest:v17.2-middleware",
          "ghcr.io/supabase/postgrest:v17.2-middleware",
          "supabase/postgrest:v17.2-middleware",
        ]);

        // The last registry denies access, which says nothing about whether the tag exists.
        const rateLimited = {
          exitCode: 1,
          stderr:
            'Error response from daemon: failed to resolve reference "docker.io/supabase/postgrest:v17.2-middleware": pull access denied, repository does not exist or may require authorization',
        };
        const oneRateLimited = mockSpawner([
          missing,
          missing,
          rateLimited,
          rateLimited,
          rateLimited,
        ]);
        const fiber = yield* makeDockerImageResolver(oneRateLimited.spawner)(
          "supabase/postgrest:v17.2-middleware",
        ).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("4 seconds");
        yield* TestClock.adjust("8 seconds");
        const mixed = yield* Fiber.join(fiber);

        expect(mixed.imageNotFound).toBe(false);
      }),
  );

  it.effect(
    "resolves successfully once a retried pull succeeds, without waiting for the second backoff",
    () =>
      Effect.gen(function* () {
        const stderrChunks: Array<unknown> = [];
        const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
        globalThis.process.stderr.write = ((chunk: unknown) => {
          stderrChunks.push(chunk);
          return true;
        }) as typeof globalThis.process.stderr.write;

        try {
          const mock = mockSpawner([
            { exitCode: 1, stderr: "no space left on device" },
            { exitCode: 0 },
          ]);
          const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });
          const fiber = yield* resolve("supabase/postgres:17.6.1.138").pipe(
            Effect.forkChild({ startImmediately: true }),
          );

          yield* TestClock.adjust("4 seconds");
          const image = yield* Fiber.join(fiber);

          expect(mock.pulls).toHaveLength(2);
          expect(image).toBe("supabase/postgres:17.6.1.138");
          const retryBanners = stderrChunks.filter(
            (chunk): chunk is string =>
              typeof chunk === "string" && chunk.startsWith("Retrying after"),
          );
          expect(retryBanners).toEqual(["Retrying after 4s: supabase/postgres:17.6.1.138\n"]);
        } finally {
          globalThis.process.stderr.write = originalWrite;
        }
      }),
  );

  it.effect("pulls a slim image from ECR Public once GHCR keeps rate-limiting it", () =>
    Effect.gen(function* () {
      const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
      globalThis.process.stderr.write = (() => true) as typeof globalThis.process.stderr.write;

      try {
        const digest = "sha256:8fb7ae7cd0d8121c460c8756d7f2791ce9a19c3331b46987456dfa4f8b45d701";
        const slim = `ghcr.io/supabase/cli/postgres:17.11.0.004-r1@${digest}`;
        const mirror = `public.ecr.aws/supabase/cli/postgres:17.11.0.004-r1@${digest}`;
        const throttled = {
          exitCode: 1,
          stderr: "Error response from daemon: toomanyrequests: retry-after: 173.687µs",
        };
        const mock = mockSpawner([throttled, throttled, throttled, { exitCode: 0 }]);
        const fiber = yield* makeDockerImageResolver(mock.spawner)(slim).pipe(
          Effect.forkChild({ startImmediately: true }),
        );

        yield* TestClock.adjust("4 seconds");
        yield* TestClock.adjust("8 seconds");
        const image = yield* Fiber.join(fiber);

        expect(mock.pulls).toEqual([slim, slim, slim, mirror]);
        expect(image).toBe(mirror);
      } finally {
        globalThis.process.stderr.write = originalWrite;
      }
    }),
  );

  it.effect(
    "does not inject a blank line before the banner when the child error is newline-terminated",
    () =>
      Effect.gen(function* () {
        const stderrChunks: Array<unknown> = [];
        const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
        globalThis.process.stderr.write = ((chunk: unknown) => {
          stderrChunks.push(chunk);
          return true;
        }) as typeof globalThis.process.stderr.write;

        try {
          const mock = mockSpawner([
            { exitCode: 1, stderr: "no space left on device\n" },
            { exitCode: 0 },
          ]);
          const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });
          const fiber = yield* resolve("supabase/postgres:17.6.1.138").pipe(
            Effect.forkChild({ startImmediately: true }),
          );

          yield* TestClock.adjust("4 seconds");
          const image = yield* Fiber.join(fiber);

          expect(image).toBe("supabase/postgres:17.6.1.138");
          const transcript = stderrTranscript(stderrChunks);
          expect(transcript).toContain(
            "no space left on device\nRetrying after 4s: supabase/postgres:17.6.1.138\n",
          );
          expect(transcript).not.toContain("\n\nRetrying");
        } finally {
          globalThis.process.stderr.write = originalWrite;
        }
      }),
  );

  it.effect("gives every registry candidate its share when a deadline is passed", () => {
    // Finishing within the test timeout is itself the assertion that the guarded backoff never
    // overruns the deadline.
    const mock = mockSpawner([
      { exitCode: 1, stderr: "denied" },
      { exitCode: 1, stderr: "denied" },
      { exitCode: 1, stderr: "denied" },
    ]);
    const resolve = makeDockerImageResolver(mock.spawner, {
      SUPABASE_INTERNAL_IMAGE_REGISTRY: "",
    });
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => resolve("supabase/postgres:15", now + 500)),
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(DockerRunError);
        expect(mock.pulls.length).toBe(3);
        expect(new Set(mock.pulls).size).toBe(3);
      }),
    );
  });

  it.effect("reports exhausted candidate budgets instead of pulling past a spent deadline", () => {
    const mock = mockSpawner([]);
    const resolve = makeDockerImageResolver(mock.spawner);
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => resolve("supabase/postgres:15", now - 1_000)),
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain("candidate budget exhausted");
        expect(mock.pulls.length).toBe(0);
      }),
    );
  });

  it.effect("prints no Retrying banner when the first pull attempt succeeds", () =>
    Effect.gen(function* () {
      const stderrChunks: Array<unknown> = [];
      const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
      globalThis.process.stderr.write = ((chunk: unknown) => {
        stderrChunks.push(chunk);
        return true;
      }) as typeof globalThis.process.stderr.write;

      try {
        const mock = mockSpawner([{ exitCode: 0 }]);
        const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });

        const image = yield* resolve("supabase/postgres:17.6.1.138");

        expect(mock.pulls).toHaveLength(1);
        expect(image).toBe("supabase/postgres:17.6.1.138");
        const retryBanners = stderrChunks.filter(
          (chunk): chunk is string =>
            typeof chunk === "string" && chunk.startsWith("Retrying after"),
        );
        expect(retryBanners).toEqual([]);
      } finally {
        globalThis.process.stderr.write = originalWrite;
      }
    }),
  );

  it.effect("fails fast on a daemon-unreachable image inspect without ever attempting a pull", () =>
    Effect.gen(function* () {
      const daemonUnreachableStderr =
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
      const mock = mockSpawner([], { exitCode: 1, stderr: daemonUnreachableStderr });
      const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });

      const error = yield* resolve("supabase/postgres:17.6.1.138").pipe(Effect.flip);

      expect(error).toBeInstanceOf(DockerRunError);
      expect(error.message).toContain(daemonUnreachableStderr);
      expect(error.message).toContain(SUGGEST_DOCKER_INSTALL);
      expect(mock.pulls).toHaveLength(0);
    }),
  );

  it.effect(
    "fails fast on a non-not-found image inspect error (e.g. an auth-plugin denial) without ever attempting a pull",
    () =>
      Effect.gen(function* () {
        const authPluginDenialStderr =
          "Error response from daemon: authorization denied by plugin AuthZPlugin: no policy matched";
        const mock = mockSpawner([], { exitCode: 1, stderr: authPluginDenialStderr });
        const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });

        const error = yield* resolve("supabase/postgres:17.6.1.138").pipe(Effect.flip);

        expect(error).toBeInstanceOf(DockerRunError);
        expect(error.message).toContain(authPluginDenialStderr);
        expect(error.message).not.toContain(SUGGEST_DOCKER_INSTALL);
        expect(mock.pulls).toHaveLength(0);
      }),
  );

  it.effect(
    "treats Podman's differently worded image-inspect miss as a cache miss and proceeds to pull",
    () =>
      Effect.gen(function* () {
        const mock = mockSpawner([{ exitCode: 0 }], {
          exitCode: 1,
          stderr: "supabase/postgres:17.6.1.138: image not known",
        });
        const resolve = makeDockerImageResolver(mock.spawner, { [REGISTRY_ENV]: "docker.io" });

        const image = yield* resolve("supabase/postgres:17.6.1.138");

        expect(image).toBe("supabase/postgres:17.6.1.138");
        expect(mock.pulls).toHaveLength(1);
      }),
  );

  it.effect("surfaces the no-container-runtime message when neither docker nor podman spawns", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "not found",
          }),
        ),
      );
      const resolve = makeDockerImageResolver(spawner);

      const error = yield* Effect.flip(resolve("supabase/postgres:17.6.1.138"));

      expect(error).toBeInstanceOf(DockerRunError);
      expect(error.message).toContain(containerRuntimeNotFoundMessage);
    }),
  );

  it.effect("keeps project registry selection separate from child Docker environment", () =>
    Effect.gen(function* () {
      const projectEnv = { [REGISTRY_ENV]: "docker.io", DOCKER_HOST: "project-daemon" };
      const ordinary = mockSpawner([{ exitCode: 0 }]);
      yield* makeDockerImageResolver(ordinary.spawner, projectEnv)("supabase/postgres:15");
      expect(ordinary.imageInspectOptions[0]?.env).toBeUndefined();
      expect(ordinary.pullOptions[0]?.env).toBeUndefined();

      const local = mockSpawner([{ exitCode: 0 }]);
      yield* makeDockerImageResolver(local.spawner, projectEnv, {
        DOCKER_HOST: projectEnv.DOCKER_HOST,
      })("supabase/postgres:15");
      expect(local.imageInspectOptions[0]?.env).toEqual({ DOCKER_HOST: "project-daemon" });
      expect(local.pullOptions[0]?.env).toEqual({ DOCKER_HOST: "project-daemon" });
    }),
  );
});
