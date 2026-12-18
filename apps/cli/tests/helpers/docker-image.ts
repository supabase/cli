import * as Platform from "../../src/shared/runtime/platform.ts";
import { Cause, Clock, Data, Duration, Effect, Layer } from "effect";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process";
import type { ChildProcessSpawner as ChildProcessSpawnerTag } from "effect/process/ChildProcessSpawner";

import { makeDockerImageResolver } from "../../src/command-internal/docker-image-resolve.ts";

type Spawner = ChildProcessSpawnerTag["Service"];

// Overall per-image ceiling, kept below the tightest e2e test budget (120s): a stalled registry
// must leave the caller room to run its test body.
export const RESOLVE_BUDGET_MS = 90_000;

class DockerImageError extends Data.TaggedError("DockerImageError")<{
  readonly message: string;
}> {}

const resolvedImages = new Map<string, Promise<string>>();

/**
 * Serializes distinct-image resolution — `serve-main-offline.e2e.test.ts` resolves two images and
 * relies on that ordering. Running them concurrently would put two cold pulls against the same
 * registry at the same instant, which is the `toomanyrequests` failure this helper exists to
 * avoid.
 */
let resolveQueue: Promise<unknown> = Promise.resolve();

/**
 * Resolves an image for a raw e2e `docker run`/`docker pull` by running the production resolver
 * (`makeDockerImageResolver`) against a real subprocess spawner — same candidate order, same
 * local-cache-first check, same retry ladder the CLI itself uses, so this can never drift from it.
 * A raw `docker run` of an uncached image implicit-pulls from a single registry, where CI
 * regularly fails with `toomanyrequests: Rate exceeded`; resolving first lets the ECR → GHCR →
 * Docker Hub fallback do its job.
 *
 * Returns the resolved reference the caller must use in its own docker argv.
 * Results (including failures) are memoized per process so parallel/subsequent
 * tests never re-pay the retry ladder.
 *
 * `deadline` bounds the resolve, but only for a subprocess that exits when
 * asked: the spawner's release sends one SIGTERM and then awaits the child, and
 * `forceKillAfter` does not change that — it races the signal call, not the
 * wait. A `docker` CLI that ignored SIGTERM outright could still outlast the
 * budget. Real ones don't, and the ceiling still covers what it was added for:
 * a registry that is slow rather than wedged.
 */
export function ensureImage(
  image: string,
  deadline?: number,
  // Injectable so the queue/memo behavior is unit-testable with a fake spawner;
  // every e2e caller uses the real default.
  services: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> = Platform.layer,
): Promise<string> {
  const memo = resolvedImages.get(image);
  if (memo !== undefined) return memo;
  const resolving = resolveQueue.then(() =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // A defaulted deadline is stamped when this image's turn starts, not when the caller
      // enqueued it — otherwise time spent waiting behind another image's resolution would
      // silently shrink this one's window. An explicit deadline is shared budget by contract and
      // is left as given.
      return yield* resolveImage(
        spawner,
        image,
        deadline ?? (yield* deadlineAfter(RESOLVE_BUDGET_MS)),
      );
    }).pipe(
      /* The Promise rejects with a plain Error carrying the message. */
      Effect.catch((error) =>
        Effect.die(error instanceof DockerImageError ? new Error(error.message) : error),
      ),
      Effect.provide(services),
      Effect.runPromise,
    ),
  );
  // Both the queue link and the memo swallow nothing: callers still see the
  // rejection, this only stops one failure from becoming an unhandled rejection
  // or wedging the queue for the next image.
  resolveQueue = resolving.catch(() => undefined);
  resolving.catch(() => undefined);
  resolvedImages.set(image, resolving);
  return resolving;
}

/**
 * One deadline for a whole test's image setup: pass the same value to every
 * `ensureImage` call so multi-image tests pay at most one budget in total.
 * Callers with roomier test timeouts can size the budget to their own setup
 * window.
 */
export function resolveDeadline(budgetMs = RESOLVE_BUDGET_MS): number {
  return Effect.runSync(deadlineAfter(budgetMs));
}

function deadlineAfter(budgetMs: number): Effect.Effect<number> {
  return Effect.map(Clock.currentTimeMillis, (now) => now + budgetMs);
}

/**
 * The production resolver spawns through `spawnContainerCli`, which falls back to podman when
 * docker is absent — but every caller then runs raw `docker` argv, so an image pulled by podman
 * would be invisible to the command under test. Asserts the docker CLI itself is present, turning
 * that into one clear failure instead of a confusing "docker: command not found" several steps
 * on. A client-only probe: an unreachable daemon is a different condition that the resolver
 * already reports with its own message.
 */
function requireDocker(spawner: Spawner): Effect.Effect<void, Error> {
  return spawner.exitCode(ChildProcess.make("docker", ["--version"])).pipe(
    Effect.mapError(
      () =>
        new DockerImageError({
          message: "docker is required for this test but could not be spawned",
        }),
    ),
    Effect.filterOrFail(
      (exitCode) => Number(exitCode) === 0,
      () =>
        new DockerImageError({ message: "docker is required for this test but exited non-zero" }),
    ),
    Effect.asVoid,
  );
}

/**
 * The resolve itself, taking its spawner explicitly so unit tests can drive it
 * with a fake instead of a real Docker daemon.
 */
export const resolveImage: (
  spawner: Spawner,
  image: string,
  deadline: number,
) => Effect.Effect<string, Error> = Effect.fn("DockerImage.resolveImage")(function* (
  spawner: Spawner,
  image: string,
  deadline: number,
) {
  const remainingMs = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
  return yield* requireDocker(spawner).pipe(
    // The deadline goes into the resolver, which divides it across the registry candidates — a
    // stalled registry cannot starve the ECR → GHCR → Docker Hub fallbacks behind it, and an
    // exhausted share is reported against the candidate that spent it. The outer timeout is only
    // a backstop for paths the resolver does not bound (a wedged daemon hanging `docker image
    // inspect`); its 1s grace keeps the resolver's own richer per-candidate error winning every
    // race it can.
    Effect.andThen(() => makeDockerImageResolver(spawner)(image, deadline)),
    Effect.timeout(Duration.millis(remainingMs + 1_000)),
    Effect.mapError((cause) => {
      if (Cause.isTimeoutError(cause)) {
        return new DockerImageError({
          message: `timed out resolving ${image} after ${remainingMs}ms — is the docker daemon responding?`,
        });
      }
      // The registry-pin hint only helps when the registries themselves were
      // the problem; gluing it onto a missing binary or an unreachable daemon
      // would misdirect the CI triage this helper exists to speed up.
      const hint = cause.message.includes("failed to pull docker image from all registries")
        ? " (set SUPABASE_INTERNAL_IMAGE_REGISTRY to pin one)"
        : "";
      return new DockerImageError({
        message: `failed to resolve ${image}${hint}: ${cause.message}`,
      });
    }),
  );
});
