/**
 * Resolves and pulls every image `supabase start` needs into the local Docker cache before any
 * container is created, using the same multi-registry fallback as the per-container start path.
 * This is the only pre-pull step; every image must resolve through it before a container starts.
 */

import { Data, Effect, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { Output } from "../../shared/output/output.service.ts";
import { imageTag } from "../../shared/services/slim-images.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../shared/telemetry/error-actionability.ts";
import { CONTAINER_CLI_CONCURRENCY } from "../container-cli.ts";
import { makeDockerImageResolver } from "../docker-image-resolve.ts";
import { DockerRunError } from "../docker-run.errors.ts";
import { SUGGEST_DOCKER_INSTALL, isDockerDaemonUnreachable } from "../docker-suggest.ts";
import type { PinnedImageFallback } from "./pinned-image.ts";

type Spawner = ChildProcessSpawner["Service"];

/**
 * One or more images failed to resolve/pull from every registry candidate. The message
 * aggregates every failed image's own error rather than surfacing only the first failure.
 */
export class ImagePrepullError extends Data.TaggedError("ImagePrepullError")<{
  readonly message: string;
  readonly reason: "docker_daemon" | "config" | "registry_pull" | "image_inspect";
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    switch (this.reason) {
      case "docker_daemon":
        return { ...actionability.dockerNotRunning, fingerprint_suffix: "docker_not_running" };
      case "registry_pull":
        return { ...actionability.externalNetwork, fingerprint_suffix: "registry_pull" };
      case "config":
        return { ...actionability.invalidConfig, fingerprint_suffix: "invalid_config" };
      default:
        return { ...actionability.invalidConfig, fingerprint_suffix: "image_inspect" };
    }
  }
}

/**
 * Resolves every image in `images` concurrently, at most {@link CONTAINER_CLI_CONCURRENCY} at a
 * time, through the shared registry-fallback resolver.
 *
 * Returns a map from each original image reference to the resolved image URL callers must use
 * to reference that image afterward — re-resolving the same image could land on a different
 * registry candidate on a second call. `images` is deduped internally.
 */
export function ensureImagesCached(
  spawner: Spawner,
  images: ReadonlyArray<string>,
  projectEnvValues?: Readonly<Record<string, string>>,
): Effect.Effect<ReadonlyMap<string, string>, ImagePrepullError> {
  return prepullImages(spawner, images, [], projectEnvValues).pipe(
    Effect.map((result) => result.resolved),
  );
}

/**
 * {@link ensureImagesCached} for images that may include `fallbacks`' pinned images: when every
 * registry confirms a pinned image does not exist, its bundled image is resolved in its place
 * (still keyed by the pinned reference) and one warning names the service. Returns the services
 * that fell back so callers can drop their pins for the rest of the run.
 */
export const ensurePinnedImagesCached = Effect.fn("ImagePrepull.ensurePinnedImagesCached")(
  function* (
    spawner: Spawner,
    images: ReadonlyArray<string>,
    fallbacks: ReadonlyArray<PinnedImageFallback>,
    projectEnvValues?: Readonly<Record<string, string>>,
  ) {
    const output = yield* Output;
    const { resolved, fellBack } = yield* prepullImages(
      spawner,
      images,
      fallbacks,
      projectEnvValues,
    );
    for (const entry of fellBack) {
      yield* output.warn(
        `${entry.service}: linked ${entry.pin} has no published image; using the bundled ${imageTag(entry.bundled) ?? entry.bundled}`,
      );
    }
    return { resolved, fellBack: fellBack.map((entry) => entry.service) };
  },
);

interface ResolvedImage {
  readonly url: string;
  readonly fellBack: PinnedImageFallback | undefined;
}

function prepullImages(
  spawner: Spawner,
  images: ReadonlyArray<string>,
  fallbacks: ReadonlyArray<PinnedImageFallback>,
  projectEnvValues?: Readonly<Record<string, string>>,
): Effect.Effect<
  {
    readonly resolved: ReadonlyMap<string, string>;
    readonly fellBack: ReadonlyArray<PinnedImageFallback>;
  },
  ImagePrepullError
> {
  const uniqueImages = [...new Set(images)];
  const resolveImage = makeDockerImageResolver(spawner, projectEnvValues);
  const fallbackByImage = new Map(fallbacks.map((entry) => [entry.image, entry]));
  const resolveWithFallback = (image: string) => {
    const fallback = fallbackByImage.get(image);
    const pinned = resolveImage(image).pipe(
      Effect.map((url): ResolvedImage => ({ url, fellBack: undefined })),
    );
    return fallback === undefined
      ? pinned
      : pinned.pipe(
          Effect.catchIf(
            (error) => error.imageNotFound === true,
            () =>
              resolveImage(fallback.bundled).pipe(
                Effect.map((url): ResolvedImage => ({ url, fellBack: fallback })),
                Effect.mapError(
                  (error) =>
                    new DockerRunError({
                      message: `${fallback.service}: linked ${fallback.pin} has no published image, and the bundled ${fallback.bundled} failed too: ${error.message}`,
                      reason: error.reason,
                      daemonDown: error.daemonDown,
                    }),
                ),
              ),
          ),
        );
  };

  return Effect.gen(function* () {
    const results = yield* Effect.forEach(
      uniqueImages,
      (image) =>
        resolveWithFallback(image).pipe(
          Effect.result,
          Effect.withSpan("ImagePrepull.resolveImage", { attributes: { "image.name": image } }),
        ),
      { concurrency: CONTAINER_CLI_CONCURRENCY },
    );

    const resolved = new Map<string, string>();
    const fellBack: Array<PinnedImageFallback> = [];
    const failures: Array<string> = [];
    let failureReason: ImagePrepullError["reason"] = "image_inspect";
    for (const [index, image] of uniqueImages.entries()) {
      const result = results[index];
      if (result === undefined || Result.isFailure(result)) {
        failures.push(result === undefined ? `${image}: unknown error` : result.failure.message);
        if (result !== undefined) {
          const failure = result.failure;
          if (failure.reason === "spawn" || failure.daemonDown) {
            failureReason = "docker_daemon";
          } else if (failure.reason === "config" && failureReason !== "docker_daemon") {
            failureReason = "config";
          } else if (
            failure.reason === "pull" &&
            failureReason !== "docker_daemon" &&
            failureReason !== "config"
          ) {
            failureReason = "registry_pull";
          }
        }
        continue;
      }
      resolved.set(image, result.success.url);
      if (result.success.fellBack !== undefined) {
        fellBack.push(result.success.fellBack);
      }
    }

    yield* Effect.annotateCurrentSpan({
      "image.failed_count": failures.length,
      "image.fallback_count": fellBack.length,
    });
    if (failures.length > 0) {
      // The install hint is appended once after every resolve finishes, rather than emitted
      // from inside the resolver, to avoid duplicate hints from concurrent failures.
      const hint = failures.some(isDockerDaemonUnreachable) ? `\n\n${SUGGEST_DOCKER_INSTALL}` : "";
      return yield* new ImagePrepullError({
        message: `${failures.join("\n")}${hint}`,
        reason: failureReason,
      });
    }

    return { resolved, fellBack };
  }).pipe(
    Effect.withSpan("ImagePrepull.ensureImagesCached", {
      attributes: { "image.count": uniqueImages.length },
    }),
  );
}
