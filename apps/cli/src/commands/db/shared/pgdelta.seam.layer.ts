import { Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect";
import type { SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { CommandSettings } from "../../../config/command-settings.service.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { CliConfigValues } from "../../../config/cli-config-values.service.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { ExperimentalFlag } from "../../../command-internal/global-flags.ts";
import { spawnContainerCli } from "../../../command-internal/container-cli.ts";
import { resolveDbImage } from "../../../command-internal/db-image.ts";
import { readDbConfig } from "../../../command-internal/db-config.read.ts";
import { getRegistryImageUrl } from "../../../command-internal/docker-registry.ts";
import { isDockerDaemonUnreachable } from "../../../command-internal/docker-suggest.ts";
import { imageDigest, imageTag, isSlimImageRef } from "../../../shared/services/slim-images.ts";
import { upstreamVersionFromTag } from "../../../shared/services/services.shared.ts";
import { localDbState } from "../../../command-internal/db-bootstrap/local-db-running.ts";
import { startLocalDatabase } from "../../../command-internal/db-bootstrap/start-local-database.ts";
import { localDbContainerId } from "../../../command-internal/docker-ids.ts";
import { DeclarativeShadowDbError } from "./pgdelta.errors.ts";
import { DeclarativeSeam } from "./pgdelta.seam.service.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import { StackApi, stackApiLayer } from "../../../command-internal/stack-api.ts";
import { stackEnsurePostgresOnlyStarted } from "../../../command-internal/stack-local-database.ts";
import { StackCatalogSetup } from "../../../command-internal/stack-catalog-setup.ts";
import { captureStackSelectorFlags } from "../../../command-internal/stack-target.ts";

const shadowDockerCause = (stderr: string): { readonly docker: "daemon" } | Record<never, never> =>
  isDockerDaemonUnreachable(stderr) ? { docker: "daemon" } : {};

/**
 * Whether an underlying failure signals the Docker daemon is unreachable, across every tagged
 * error class this seam composes over. Checked structurally (`reason`/`docker`/`daemonDown`
 * fields) rather than per-tag, so a new error class in the union can't silently drop its own
 * daemon signal.
 */
function hasDaemonSignal(cause: {
  readonly message: string;
  readonly reason?: unknown;
  readonly docker?: unknown;
  readonly daemonDown?: unknown;
}): boolean {
  return (
    cause.reason === "docker_daemon" ||
    cause.reason === "daemon" ||
    cause.docker === "daemon" ||
    cause.daemonDown === true
  );
}

/**
 * Maps any failure from the native local-database bring-up stack into the seam's own
 * {@link DeclarativeShadowDbError}. Every component error class declares `message: string`, so
 * this accepts the whole union structurally rather than enumerating each tag.
 */
export const toShadowDbError = (cause: {
  readonly message: string;
  readonly reason?: unknown;
  readonly docker?: unknown;
  readonly daemonDown?: unknown;
  readonly suggestion?: unknown;
}) =>
  new DeclarativeShadowDbError({
    message: `failed to provision the shadow database: ${cause.message}`,
    ...(hasDaemonSignal(cause) ? { docker: "daemon" as const } : {}),
    ...(typeof cause.suggestion === "string" ? { suggestion: cause.suggestion } : {}),
  });

/**
 * Real `DeclarativeSeam`: fully native. `ensureLocalDatabaseStarted` shares the same
 * `startLocalDatabase` bring-up `db start` uses.
 */
export const declarativeSeamLayer = Layer.effect(
  DeclarativeSeam,
  Effect.gen(function* () {
    const cliSettings = yield* CommandSettings;
    const stackApi = yield* StackApi;
    const spawner = yield* ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Captures every service `startLocalDatabase` needs into a plain `Context`, so each
    // closure below can `Effect.provideContext` it and satisfy `DeclarativeSeamShape` without
    // hand-enumerating every transitive dependency.
    const experimentalFlag = yield* ExperimentalFlag;
    const provideStackSelector = yield* captureStackSelectorFlags;
    const cliArgs = yield* CliArgs;
    const stackCatalogSetup = yield* StackCatalogSetup;
    const cliConfigValues = yield* CliConfigValues;
    const context = yield* Effect.context<StartLocalDatabaseDeps | SecureRandom.SecureRandom>();

    return DeclarativeSeam.of({
      ensureLocalDatabaseStarted: Effect.gen(function* () {
        const backend = yield* currentStackBackend;
        if (backend.kind === "stack") {
          /* A schema command only needs the database up, so it uses a running owner on whatever
             address it listens on. When it launches the owner itself, the configured address
             applies. The wide-listen warning follows `db start`. */
          return yield* Effect.gen(function* () {
            const { warning } = yield* stackEnsurePostgresOnlyStarted({ adoptRunningOwner: true });
            if (warning !== undefined) yield* (yield* Output).warn(warning);
          }).pipe(
            provideStackSelector,
            Effect.scoped,
            Effect.provideContext(context),
            Effect.provideService(StackApi, stackApi),
            Effect.provideService(ExperimentalFlag, experimentalFlag),
            Effect.provideService(CliArgs, cliArgs),
            Effect.provideService(StackCatalogSetup, stackCatalogSetup),
            Effect.provideService(CliConfigValues, cliConfigValues),
            Effect.mapError(
              (cause) =>
                new DeclarativeShadowDbError({
                  message: cause.message,
                  ...(cause.daemonDown === true ? { docker: "daemon" as const } : {}),
                  ...(cause.suggestion !== undefined ? { suggestion: cause.suggestion } : {}),
                }),
            ),
          );
        }
        const dbState = yield* localDbState(spawner, fs, path, cliSettings.workdir).pipe(
          // Satisfies the probe's `LocalDockerEngine` requirement from the captured deps.
          Effect.provideContext(context),
          Effect.mapError(
            (cause) =>
              new DeclarativeShadowDbError({
                message: cause.message,
                ...(cause.daemonDown === true ? { docker: "daemon" as const } : {}),
                // The inspect error's Docker-install recovery text must survive the seam, or
                // the normalizer falls back to its generic debug hint.
                ...(cause.suggestion !== undefined ? { suggestion: cause.suggestion } : {}),
              }),
          ),
        );
        if (dbState.exists && dbState.running) return; // the seam never prints anything here.
        yield* startLocalDatabase().pipe(
          Effect.provideContext(context),
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new DeclarativeShadowDbError({
                message: `failed to start local database: ${cause.message}`,
                ...(hasDaemonSignal(cause) ? { docker: "daemon" as const } : {}),
                ...("suggestion" in cause && typeof cause.suggestion === "string"
                  ? { suggestion: cause.suggestion }
                  : {}),
              }),
          ),
        );
      }).pipe(Effect.withSpan("DeclarativeSeam.ensureLocalDatabaseStarted")),
      ensureLocalPostgresImageCurrent: Effect.gen(function* () {
        const backend = yield* currentStackBackend;
        if (backend.kind === "stack") return;
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const toml = yield* readDbConfig(fs, path, cliSettings.workdir).pipe(
              Effect.provideService(CliConfigValues, cliConfigValues),
              Effect.mapError(
                (error) =>
                  new DeclarativeShadowDbError({
                    message: `failed to read config for local Postgres image check: ${error.message}`,
                  }),
              ),
            );
            const { image } = yield* resolveDbImage(
              fs,
              path,
              cliSettings.workdir,
              toml.majorVersion,
              Option.getOrUndefined(toml.orioledbVersion),
            );
            const projectId = yield* cliConfigValues
              .load({ workdir: cliSettings.workdir, projectRef: Option.none() })
              .pipe(
                Effect.flatMap((snapshot) => snapshot.get(CliConfigKeys.projectId)),
                Effect.map(({ value }) => value),
                Effect.mapError(
                  (error) =>
                    new DeclarativeShadowDbError({
                      message: `failed to read config for local Postgres image check: ${error.message}`,
                    }),
                ),
              );
            const containerId = localDbContainerId(projectId);
            const child = yield* spawnContainerCli(spawner, ["container", "inspect", containerId], {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              extendEnv: true,
            }).pipe(
              Effect.mapError(
                () =>
                  new DeclarativeShadowDbError({
                    message: "failed to inspect local Postgres container.",
                    docker: "daemon",
                  }),
              ),
            );
            const stdoutChunks = yield* Stream.runCollect(child.stdout).pipe(
              Effect.mapError(
                () =>
                  new DeclarativeShadowDbError({
                    message: "failed to inspect local Postgres container.",
                    docker: "daemon",
                  }),
              ),
            );
            const stderrChunks = yield* Stream.runCollect(child.stderr).pipe(
              Effect.mapError(
                () =>
                  new DeclarativeShadowDbError({
                    message: "failed to inspect local Postgres container.",
                    docker: "daemon",
                  }),
              ),
            );
            const inspectExit = yield* child.exitCode.pipe(
              Effect.map(Number),
              Effect.mapError(
                () =>
                  new DeclarativeShadowDbError({
                    message: "failed to inspect local Postgres container.",
                    docker: "daemon",
                  }),
              ),
            );
            const decodeChunks = (chunks: ReadonlyArray<Uint8Array>): string => {
              const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
              const bytes = new Uint8Array(total);
              let offset = 0;
              for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.length;
              }
              return new TextDecoder().decode(bytes).trim();
            };
            const stderr = decodeChunks(stderrChunks);
            const stdout = decodeChunks(stdoutChunks);
            if (inspectExit !== 0) {
              if (isMissingContainerInspectError(stderr)) return;
              return yield* new DeclarativeShadowDbError({
                message:
                  stderr.length > 0
                    ? `failed to inspect local Postgres container: ${stderr}`
                    : "failed to inspect local Postgres container.",
                ...shadowDockerCause(stderr),
              });
            }
            const actual = resolveContainerInspectImageName(stdout);
            const expected = yield* getRegistryImageUrl(image, toml.projectEnv).pipe(
              Effect.mapError(
                (error) =>
                  new DeclarativeShadowDbError({
                    message: `failed to resolve local Postgres image registry: ${error.message}`,
                  }),
              ),
              Effect.map((value) => value.trim()),
            );
            const actualTag = imageTag(actual);
            const expectedTag = imageTag(expected);
            if (actual.length === 0 || actualTag === undefined || expectedTag === undefined) {
              return;
            }
            // A slim ref's ECR Public mirror is the same family; any other family mismatch
            // (e.g. a docker.io container satisfying a ghcr.io/supabase/cli
            // expectation) is stale even when the upstream versions happen to match.
            const familyMismatch = isSlimImageRef(expected) !== isSlimImageRef(actual);
            if (!familyMismatch) {
              // Same family: within slim, a `-r<N>` hotfix bump must still be caught, so compare
              // the digest when both refs carry one (most precise), or the full tag otherwise —
              // never the bare upstream version, which would mask a same-upstream revision drift.
              const actualDigest = imageDigest(actual);
              const expectedDigest = imageDigest(expected);
              const current =
                actualDigest !== undefined && expectedDigest !== undefined
                  ? actualDigest === expectedDigest
                  : actualTag === expectedTag;
              if (current) return;
            }
            // Across families, only the upstream version is comparable (a slim tag's `-r<N>`
            // has no docker.io equivalent) — used to pick the remediation wording, not staleness:
            // a family mismatch is always stale.
            const upstreamMatches =
              upstreamVersionFromTag(actualTag) === upstreamVersionFromTag(expectedTag);
            const remediation =
              familyMismatch && upstreamMatches
                ? "The tags match but the image family does not (slim vs docker.io). Run supabase stop, then supabase start with the same SUPABASE_USE_SLIM_IMAGES setting before syncing declarative schemas."
                : "Run supabase stop --all --no-backup, then supabase start before syncing declarative schemas.";
            return yield* new DeclarativeShadowDbError({
              message: `local Postgres container image is stale: running ${actual} but expected ${expected}. ${remediation}`,
            });
          }),
        );
      }).pipe(Effect.withSpan("DeclarativeSeam.ensureLocalPostgresImageCurrent")),
    });
  }),
).pipe(Layer.provide(stackApiLayer));

type StartLocalDatabaseDeps =
  ReturnType<typeof startLocalDatabase> extends Effect.Effect<infer _A, infer _E, infer R>
    ? R
    : never;

export function isMissingContainerInspectError(stderr: string): boolean {
  return stderr.toLowerCase().includes("no such container");
}

const decodeInspectJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export function resolveContainerInspectImageName(stdout: string): string {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return "";
  const parsed = decodeInspectJson(trimmed);
  if (Option.isNone(parsed)) return trimmed;
  const inspect = Array.isArray(parsed.value) ? parsed.value[0] : parsed.value;
  if (!isJsonRecord(inspect)) return "";
  const imageName = inspect["ImageName"];
  if (typeof imageName === "string" && imageName.trim().length > 0) {
    return imageName.trim();
  }
  const config = inspect["Config"];
  if (!isJsonRecord(config)) return "";
  const configImage = config["Image"];
  return typeof configImage === "string" && configImage.trim().length > 0 ? configImage.trim() : "";
}

function isJsonRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null;
}
