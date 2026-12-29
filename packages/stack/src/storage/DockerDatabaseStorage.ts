import {
  Cause,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ChildProcess } from "effect/process";
import type {
  ChildProcessHandle,
  ChildProcessSpawner as ChildProcessSpawnerService,
} from "effect/process/ChildProcessSpawner";
import { resolveArtifact, type ArtifactPin } from "../Artifacts.ts";
import {
  databaseIdentity,
  databaseIdentityMismatch,
  databaseReadyMarkerFile,
  readDatabaseIdentity,
  recordDatabaseIdentity,
  removeDatabaseIdentity,
} from "../internal/database-reuse.ts";
import { failureMessage } from "../internal/failure-message.ts";
import { removeSchemaWriters } from "../internal/schema-writers.ts";
import { testRunLabelArgs as readTestRunLabelArgs } from "../internal/test-run-label.ts";
import * as Publication from "../namespace/Publication.ts";
import type { ContainerRuntime, EngineTarget } from "../runtime/Container.ts";
import { composeProjectFor } from "../runtime/ContainerName.ts";
import type { DatabaseRuntime } from "../services/Database.ts";
import {
  DatabaseSnapshotError,
  instanceSnapshotsDirectory,
  makeSnapshotStore,
  type SnapshotScope,
} from "../services/DatabaseSnapshot.ts";
import type { DockerHelperRegistry } from "./DockerHelperRegistry.ts";
import { makeDockerSnapshotBackend, shellQuote } from "./DockerSnapshotBackend.ts";

const Marker = Schema.Struct({
  backend: Schema.Literals(["docker", "host"]),
  volume: Schema.optionalKey(Schema.String),
  namespace: Schema.String,
  cacheNamespace: Schema.String,
  daemonId: Schema.optionalKey(Schema.String),
  initialized: Schema.Boolean,
});
type Marker = Schema.Schema.Type<typeof Marker>;
const DaemonIdentity = Schema.Struct({
  daemonId: Schema.String,
  clientMajor: Schema.Finite,
  serverMajor: Schema.Finite,
});
type DaemonIdentity = Schema.Schema.Type<typeof DaemonIdentity>;
interface ResolvedDaemon extends DaemonIdentity {
  readonly stateDigest: string;
  readonly volume: string;
  readonly cacheDigest: string;
  /** True when this process queried the daemon, rather than reading the cache file. */
  readonly observed: boolean;
  /** True when the shared volume was already present on this daemon. */
  readonly volumeConfirmed: boolean;
}

export class DockerDatabaseStorageError extends Schema.TaggedError<
  DockerDatabaseStorageError,
  { readonly brand: unique symbol }
>()("DockerDatabaseStorageError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export interface DatabaseStorageMount {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly type?: "bind" | "volume";
  readonly volumeSubpath?: string;
}

export interface DockerDatabaseStorage {
  readonly prepare: (pin: ArtifactPin) => Effect.Effect<void, DockerDatabaseStorageError>;
  readonly needsDataChown: Effect.Effect<boolean, DockerDatabaseStorageError>;
  readonly mount: (
    pin: ArtifactPin,
  ) => Effect.Effect<DatabaseStorageMount, DockerDatabaseStorageError>;
  readonly markInitialized: (pin: ArtifactPin) => Effect.Effect<void, DockerDatabaseStorageError>;
  readonly removeData: (pin: ArtifactPin) => Effect.Effect<void, DockerDatabaseStorageError>;
  readonly destroyData: (pin: ArtifactPin) => Effect.Effect<void, DockerDatabaseStorageError>;
  readonly saveSnapshot: (
    pin: ArtifactPin,
    key: string,
    scope?: SnapshotScope,
  ) => Effect.Effect<void, DockerDatabaseStorageError>;
  readonly restoreSnapshot: (
    pin: ArtifactPin,
    key: string,
    scope?: SnapshotScope,
  ) => Effect.Effect<boolean, DockerDatabaseStorageError>;
}

// Snapshot failures keep the protocol's operation so both engines report the same step.
const errorFor = (operation: string, cause: unknown) =>
  Schema.is(DockerDatabaseStorageError)(cause)
    ? cause
    : Schema.is(DatabaseSnapshotError)(cause)
      ? new DockerDatabaseStorageError({
          operation: cause.operation,
          message: cause.message,
          cause,
        })
      : new DockerDatabaseStorageError({ operation, message: failureMessage(cause), cause });

/** Reads Docker's RFC 3339 or Podman's Go-default creation time as whole Unix seconds. */
const createdEpochSeconds = (created: string): Option.Option<string> => {
  const iso = created
    .trim()
    .replace(/\.\d+/u, "")
    .replace(/^(\S+) (\S+) ([+-]\d{2})(\d{2})\b.*$/u, "$1T$2$3:$4");
  const millis = Date.parse(iso);
  return Number.isNaN(millis) ? Option.none() : Option.some(String(Math.floor(millis / 1000)));
};

const parseMajor = (version: string): number | undefined => {
  const major = Number(version.trim().split(".")[0]);
  return Number.isInteger(major) ? major : undefined;
};

/** Derives the shared Docker volume name from a state-root/daemon identity digest. */
const volumeNameFor = (stateDigest: string): string => `supabase-db-${stateDigest.slice(0, 32)}`;

/** Labels volumes and containers this run creates, when `SUPABASE_STACK_TEST_RUN` is set. */
const testRunLabelArgs = Effect.fn("DockerDatabaseStorage.testRunLabelArgs")(function* () {
  return yield* readTestRunLabelArgs.pipe(Effect.mapError((cause) => errorFor("config", cause)));
});

/** Owns the placement and lifecycle of one database's Docker data and snapshot namespaces. */
export const makeDockerDatabaseStorage = Effect.fn("DockerDatabaseStorage.make")(
  (options: {
    readonly runtime: DatabaseRuntime;
    /** The engine endpoint and identity the owner resolved once at startup. */
    readonly target: EngineTarget;
    readonly stackId: string;
    readonly instanceId: string;
    readonly project?: string;
    readonly instanceRoot: string;
    readonly root: string;
    readonly cacheRoot: string;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly crypto: SecureRandom.SecureRandom["Service"];
    readonly digest: Digest.Digest["Service"];
    readonly container: ContainerRuntime | undefined;
    readonly spawner: ChildProcessSpawnerService["Service"];
    readonly helpers?: DockerHelperRegistry;
  }): Effect.Effect<DockerDatabaseStorage, DockerDatabaseStorageError, Scope.Scope> =>
    Effect.gen(function* () {
      const markerPath = options.path.join(options.instanceRoot, ".supabase-database-storage.json");
      // Atomic (stage, fsync, rename, fsync the directory), so a kill mid-write leaves the prior
      // marker fully decodable rather than a partially written one.
      const publishMarker = (content: string) =>
        Publication.publish(options.fs, options.path, {
          target: markerPath,
          content,
        }).pipe(Effect.mapError((cause) => errorFor("marker", cause)));
      const composeHelperLabels = [
        "--label",
        `com.docker.compose.project=${composeProjectFor(options.stackId, options.project)}`,
        "--label",
        "com.docker.compose.service=database-helper",
      ];
      const stateRoot = options.path.dirname(options.path.dirname(options.root));
      const dataNamespace = `instance-${options.stackId}-${options.instanceId}`;
      const hash = (value: string) =>
        options.digest
          .digest(Digest.sha256, new TextEncoder().encode(value))
          .pipe(
            Effect.map((bytes) =>
              Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
            ),
          );
      const encodeMarker = Schema.encodeEffect(Schema.fromJsonString(Marker));
      const validateMarker = (marker: Marker) =>
        Effect.gen(function* () {
          if (
            marker.namespace !== dataNamespace ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(marker.namespace) ||
            !/^cache-[a-f0-9]{32}$/u.test(marker.cacheNamespace) ||
            (marker.volume !== undefined &&
              !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/u.test(marker.volume))
          )
            return yield* errorFor("data", "Recorded database storage identity is invalid");
          return marker;
        });
      // engineCommand is created just below; callers run only after this assignment.
      let resolveDaemon: (
        forceLive: boolean,
      ) => Effect.Effect<ResolvedDaemon, DockerDatabaseStorageError> = () =>
        Effect.die("Docker daemon identity was resolved before the engine command existed");
      const hostData = options.path.join(options.instanceRoot, "data");
      const hasUnmarkedData = Effect.gen(function* () {
        if (
          !(yield* options.fs
            .exists(hostData)
            .pipe(Effect.mapError((cause) => errorFor("data", cause))))
        )
          return false;
        return yield* options.fs.readDirectory(hostData).pipe(
          Effect.map((entries) => entries.length > 0),
          // An inaccessible directory cannot be proven empty; treat it as non-empty.
          Effect.orElseSucceed(() => true),
        );
      });
      // This package always writes the storage marker before populating data, so non-empty
      // unmarked data indicates a corrupted state rather than legacy data.
      const rejectUnmarkedData = Effect.gen(function* () {
        if (yield* hasUnmarkedData)
          return yield* errorFor("data", "Database data exists without a storage marker");
      });
      const selectedCache = yield* Ref.make<Marker | undefined>(undefined);
      const selectionLock = yield* Semaphore.make(1);
      const selected = selectionLock.withPermit(
        Effect.gen(function* () {
          const cached = yield* Ref.get(selectedCache);
          if (cached !== undefined) return cached;
          const value = yield* Effect.gen(function* () {
            if (options.runtime === "native" || options.container === undefined)
              return {
                backend: "host" as const,
                namespace: dataNamespace,
                cacheNamespace: "native",
                initialized: false,
              };
            // Podman has no volume-subpath backend; its data always lives in host directories.
            if (options.target.engine === "podman") {
              const present = yield* options.fs
                .exists(markerPath)
                .pipe(Effect.mapError((cause) => errorFor("marker", cause)));
              yield* options.fs
                .makeDirectory(options.cacheRoot, { recursive: true })
                .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
              const cacheRoot = yield* options.fs
                .realPath(options.cacheRoot)
                .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
              const cacheNamespace = `cache-${(yield* hash(cacheRoot)).slice(0, 32)}`;
              if (present) {
                const marker = yield* options.fs.readFileString(markerPath).pipe(
                  Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Marker))),
                  Effect.mapError((cause) => errorFor("marker", cause)),
                  Effect.flatMap(validateMarker),
                );
                if (marker.cacheNamespace === cacheNamespace) return marker;
                const updated = { ...marker, cacheNamespace };
                yield* publishMarker(yield* encodeMarker(updated));
                return updated;
              }
              yield* rejectUnmarkedData;
              const value: Marker = {
                backend: "host",
                namespace: dataNamespace,
                cacheNamespace,
                initialized: false,
              };
              yield* publishMarker(yield* encodeMarker(value));
              return value;
            }
            let resolved = yield* resolveDaemon(false);
            const markerPresent = yield* options.fs
              .exists(markerPath)
              .pipe(Effect.mapError((cause) => errorFor("marker", cause)));
            const marker = markerPresent
              ? Option.some(
                  yield* options.fs.readFileString(markerPath).pipe(
                    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Marker))),
                    Effect.mapError((cause) => errorFor("marker", cause)),
                  ),
                )
              : Option.none<Marker>();
            if (Option.isSome(marker)) {
              const validMarker = yield* validateMarker(marker.value);
              if (marker.value.backend === "docker") {
                if (
                  !resolved.observed &&
                  (validMarker.daemonId !== resolved.daemonId ||
                    validMarker.volume !== resolved.volume)
                )
                  resolved = yield* resolveDaemon(true);
                if (validMarker.daemonId !== resolved.daemonId)
                  return yield* errorFor(
                    "data",
                    "Recorded Docker database storage does not match this daemon",
                  );
                if (validMarker.volume === undefined)
                  return yield* errorFor("data", "Recorded Docker storage volume is missing");
                if (validMarker.volume !== resolved.volume)
                  return yield* errorFor(
                    "data",
                    "Recorded Docker database storage belongs to another state directory",
                  );
                if (!resolved.volumeConfirmed)
                  yield* engineCommand(["volume", "inspect", resolved.volume]).pipe(
                    Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                      !validMarker.initialized &&
                      /(?:no such volume|not found)/iu.test(cause.message)
                        ? testRunLabelArgs().pipe(
                            Effect.flatMap((testRunLabel) =>
                              engineCommand([
                                "volume",
                                "create",
                                "--label",
                                "com.supabase.stack-managed=true",
                                "--label",
                                `com.supabase.stack-state-root=${resolved.stateDigest}`,
                                ...testRunLabel,
                                resolved.volume,
                              ]),
                            ),
                            Effect.asVoid,
                          )
                        : Effect.fail(cause),
                    ),
                  );
              }
              const updated =
                validMarker.cacheNamespace === `cache-${resolved.cacheDigest.slice(0, 32)}`
                  ? validMarker
                  : {
                      ...validMarker,
                      cacheNamespace: `cache-${resolved.cacheDigest.slice(0, 32)}`,
                    };
              if (updated !== validMarker) yield* publishMarker(yield* encodeMarker(updated));
              return updated;
            }
            yield* rejectUnmarkedData;
            // Docker 26 introduced volume-subpath. Older engines retain the host-backed path.
            const backend =
              resolved.clientMajor >= 26 && resolved.serverMajor >= 26 ? "docker" : "host";
            const value: Marker = {
              backend,
              ...(backend === "docker"
                ? {
                    volume: resolved.volume,
                    daemonId: resolved.daemonId,
                  }
                : {}),
              namespace: dataNamespace,
              cacheNamespace: `cache-${resolved.cacheDigest.slice(0, 32)}`,
              initialized: false,
            };
            if (backend === "docker" && !resolved.volumeConfirmed) {
              yield* engineCommand(["volume", "inspect", resolved.volume]).pipe(
                Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                  /no such volume|not found/iu.test(cause.message)
                    ? testRunLabelArgs().pipe(
                        Effect.flatMap((testRunLabel) =>
                          engineCommand([
                            "volume",
                            "create",
                            "--label",
                            "com.supabase.stack-managed=true",
                            "--label",
                            `com.supabase.stack-state-root=${resolved.stateDigest}`,
                            ...testRunLabel,
                            resolved.volume,
                          ]),
                        ),
                        Effect.asVoid,
                      )
                    : Effect.fail(cause),
                ),
                Effect.asVoid,
              );
            }
            yield* publishMarker(yield* encodeMarker(value));
            return value;
          });
          yield* Ref.set(selectedCache, value);
          return value;
        }),
      );

      const engineCommand = Effect.fn("DockerDatabaseStorage.engineCommand")(
        (
          args: ReadonlyArray<string>,
          output: "stdout" | "all" = "stdout",
        ): Effect.Effect<string, DockerDatabaseStorageError> =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan({
                "process.executable.name": options.target.engine,
                "process.arg_count": args.length,
              });
              const child = yield* options.spawner
                .spawn(
                  ChildProcess.make(options.target.engine, [...options.target.argv, ...args], {
                    stdin: "ignore",
                    forceKillAfter: "5 seconds",
                  }),
                )
                .pipe(Effect.mapError((cause) => errorFor("engine", cause)));
              const [stdout, stderr, code] = yield* Effect.all(
                [
                  child.stdout.pipe(
                    Stream.decodeText,
                    Stream.runFold(
                      () => "",
                      (all: string, chunk: string) => all + chunk,
                    ),
                  ),
                  child.stderr.pipe(
                    Stream.decodeText,
                    Stream.runFold(
                      () => "",
                      (all: string, chunk: string) => all + chunk,
                    ),
                  ),
                  child.exitCode.pipe(Effect.mapError((cause) => errorFor("engine", cause))),
                ],
                { concurrency: "unbounded" },
              );
              yield* Effect.annotateCurrentSpan("process.exit_code", Number(code));
              if (Number(code) !== 0)
                return yield* errorFor(
                  "engine",
                  stderr.trim() || `Container engine exited with ${code}`,
                );
              return output === "all"
                ? [stdout.trim(), stderr.trim()].filter((part) => part !== "").join("\n")
                : stdout.trim();
            }),
          ).pipe(Effect.mapError((cause) => errorFor("engine", cause))),
      );
      /* A stalled daemon never answers `rm`, and every caller pins the owner while it waits, so
         the wait is bounded. `timeoutOrElse` starts its source interruptible even inside the
         uninterruptible cleanup regions that call this, so the engine child is killed on timeout. */
      const removeContainer = Effect.fn("DockerDatabaseStorage.removeContainer")((name: string) =>
        engineCommand(["rm", "-f", name]).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(
                errorFor("engine", `Container engine did not remove ${name} within 10 seconds`),
              ),
          }),
          Effect.asVoid,
        ),
      );
      const daemonIdentityRef = yield* Ref.make<ResolvedDaemon | undefined>(undefined);
      const encodeDaemonIdentity = Schema.encodeEffect(Schema.fromJsonString(DaemonIdentity));
      const identityPath = options.path.join(options.cacheRoot, "docker-daemon-identity.json");
      const volumePresent = (name: string) =>
        engineCommand(["volume", "inspect", name]).pipe(
          Effect.as(true),
          Effect.catchTag("DockerDatabaseStorageError", (cause) =>
            /no such volume|not found/iu.test(cause.message)
              ? Effect.succeed(false)
              : Effect.fail(cause),
          ),
        );
      // The daemon id is the owner's own pinned target, resolved once at startup; only the
      // version, which that target's identity says nothing about, still needs the daemon itself.
      const probeDaemonVersion: Effect.Effect<DaemonIdentity, DockerDatabaseStorageError> =
        Effect.gen(function* () {
          const daemonId = options.target.daemonId;
          const version = yield* engineCommand([
            "version",
            "--format",
            "{{.Client.Version}}|{{.Server.Version}}",
          ]);
          const [clientVersion, serverVersion] = version.split("|");
          const clientMajor = parseMajor(clientVersion ?? "");
          const serverMajor = parseMajor(serverVersion ?? "");
          if (clientMajor === undefined || serverMajor === undefined)
            return yield* errorFor("engine", "Docker returned an invalid version");
          const identity = { daemonId, clientMajor, serverMajor };
          // The next process, including a shadow diff, reuses this instead of asking the daemon.
          yield* encodeDaemonIdentity(identity).pipe(
            Effect.flatMap((encoded) =>
              options.fs.writeFileString(identityPath, encoded, { mode: 0o600 }),
            ),
            Effect.ignore,
          );
          return identity;
        });
      const readDaemonIdentity = options.fs.readFileString(identityPath).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(DaemonIdentity))),
        Effect.orElseSucceed(() => undefined),
      );
      resolveDaemon = (forceLive) =>
        Effect.gen(function* () {
          if (!forceLive) {
            const remembered = yield* Ref.get(daemonIdentityRef);
            if (remembered !== undefined) return remembered;
          }
          const canonicalStateRoot = yield* options.fs
            .realPath(stateRoot)
            .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
          yield* options.fs
            .makeDirectory(options.cacheRoot, { recursive: true })
            .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
          const canonicalCacheRoot = yield* options.fs
            .realPath(options.cacheRoot)
            .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
          const cacheDigest = yield* hash(canonicalCacheRoot);
          const describe = (
            identity: DaemonIdentity,
            observed: boolean,
            volumeConfirmed: boolean,
          ) =>
            Effect.map(hash(`${canonicalStateRoot}\0${identity.daemonId}`), (stateDigest) => ({
              ...identity,
              stateDigest,
              volume: volumeNameFor(stateDigest),
              cacheDigest,
              observed,
              volumeConfirmed,
            }));
          if (!forceLive) {
            const cached = yield* readDaemonIdentity;
            if (
              cached !== undefined &&
              cached.daemonId.length > 0 &&
              Number.isInteger(cached.clientMajor) &&
              Number.isInteger(cached.serverMajor)
            ) {
              const candidate = yield* describe(cached, false, false);
              if (yield* volumePresent(candidate.volume)) {
                const accepted = { ...candidate, volumeConfirmed: true };
                yield* Ref.set(daemonIdentityRef, accepted);
                return accepted;
              }
            }
          }
          const resolved = yield* describe(yield* probeDaemonVersion, true, false);
          yield* Ref.set(daemonIdentityRef, resolved);
          return resolved;
        });
      const validateDockerMarkerIdentity = (marker: Marker) =>
        Effect.gen(function* () {
          let resolved = yield* resolveDaemon(false);
          const matches = (candidate: ResolvedDaemon) =>
            marker.daemonId === candidate.daemonId && marker.volume === candidate.volume;
          if (!matches(resolved) && !resolved.observed) resolved = yield* resolveDaemon(true);
          if (marker.daemonId !== resolved.daemonId)
            return yield* errorFor(
              "destroy",
              "Recorded Docker database storage belongs to another daemon; switch back to the original Docker context before destroying it",
            );
          const canonicalStateRoot = yield* options.fs
            .realPath(stateRoot)
            .pipe(Effect.mapError((cause) => errorFor("identity", cause)));
          const stateDigest = yield* hash(`${canonicalStateRoot}\0${resolved.daemonId}`);
          const expectedVolume = volumeNameFor(stateDigest);
          if (marker.volume !== expectedVolume)
            return yield* errorFor(
              "destroy",
              "Recorded Docker database storage belongs to another state directory",
            );
        });

      const helperId = yield* Ref.make<string | undefined>(undefined);
      const helperImage = yield* Ref.make<string | undefined>(undefined);
      const helperScopeRef = yield* Ref.make<Scope.Closeable | undefined>(undefined);
      const helperCleanupPending = yield* Ref.make(false);
      const operationLock = yield* Semaphore.make(1);
      const ownerScope = yield* Scope.Scope;
      const mountField = (key: string, value: string) => {
        const field = `${key}=${value}`;
        return /[",\n\r]/u.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
      };
      const mountArgs = (mounts: ReadonlyArray<DatabaseStorageMount>) =>
        mounts.flatMap((mount) => [
          "--mount",
          [
            `type=${mount.type ?? "bind"}`,
            mountField("src", mount.source),
            mountField("dst", mount.target),
            ...(mount.volumeSubpath === undefined
              ? []
              : [mountField("volume-subpath", mount.volumeSubpath)]),
            ...(mount.readOnly ? ["ro"] : []),
          ].join(","),
        ]);
      const startAttachedHelper = Effect.fn("DockerDatabaseStorage.startAttachedHelper")(function* (
        name: string,
        mounts: ReadonlyArray<DatabaseStorageMount>,
        image: string,
        labels: ReadonlyArray<string>,
      ) {
        const testRunLabel = yield* testRunLabelArgs();
        const stderrTail = (process: ChildProcessHandle) =>
          process.stderr.pipe(
            Stream.decodeText,
            Stream.runFold(
              () => "",
              (tail, chunk) => (tail + chunk).slice(-4096),
            ),
            Effect.forkScoped,
          );
        /* Create by name before attaching so a readiness timeout's `rm -f` always finds the helper;
           `--rm -i` keeps the AutoRemove and StdinOnce of `run`, so owner death still ends it. */
        const creator = yield* options.spawner
          .spawn(
            ChildProcess.make(
              options.target.engine,
              [
                ...options.target.argv,
                "create",
                "--rm",
                "-i",
                "--name",
                name,
                "--label",
                "com.supabase.stack-managed=true",
                "--label",
                `com.supabase.stack=${options.stackId}`,
                ...labels.flatMap((label) => ["--label", label]),
                "--label",
                `com.supabase.stack-root=${options.path.resolve(options.root)}`,
                ...composeHelperLabels,
                ...testRunLabel,
                ...mountArgs(mounts),
                image,
                "/bin/sh",
                "-c",
                "trap 'exit 0' TERM INT; printf 'supabase-helper-ready\\n'; while IFS= read -r line; do :; done",
              ],
              { stdin: "ignore", stdout: "ignore", stderr: "pipe", forceKillAfter: "5 seconds" },
            ),
          )
          .pipe(Effect.mapError((cause) => errorFor("helper", cause)));
        const createStderr = yield* stderrTail(creator);
        const created = yield* creator.exitCode.pipe(Effect.timeout("30 seconds"), Effect.exit);
        if (Exit.isFailure(created))
          yield* creator
            .kill({ killSignal: "SIGTERM", forceKillAfter: "5 seconds" })
            .pipe(Effect.ignore);
        const createTail = (yield* Fiber.join(createStderr).pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        )).trim();
        if (Exit.isFailure(created) || Number(created.value) !== 0) {
          const reason = Exit.isFailure(created)
            ? Option.match(Cause.findErrorOption(created.cause), {
                onNone: () => Cause.pretty(created.cause),
                onSome: (error) =>
                  Cause.isTimeoutError(error)
                    ? "Database helper was not created within 30 seconds"
                    : failureMessage(error),
              })
            : createTail || `Container engine exited with ${created.value}`;
          return yield* errorFor(
            "helper",
            Exit.isFailure(created) && createTail !== "" ? `${reason}: ${createTail}` : reason,
          );
        }
        const child = yield* options.spawner
          .spawn(
            ChildProcess.make(
              options.target.engine,
              [...options.target.argv, "start", "--attach", "--interactive", name],
              { stdin: "pipe", stdout: "pipe", stderr: "pipe", forceKillAfter: "5 seconds" },
            ),
          )
          .pipe(Effect.mapError((cause) => errorFor("helper", cause)));
        const stderr = yield* stderrTail(child);
        const diagnosticProbe = (command: Effect.Effect<string, DockerDatabaseStorageError>) =>
          command.pipe(
            Effect.map((output) => ({ outcome: "ok" as const, output })),
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () =>
                Effect.succeed({
                  outcome: "timeout" as const,
                  output: "unavailable: timed out after 5 seconds",
                }),
            }),
            Effect.catch((cause) =>
              Effect.succeed({
                outcome: "error" as const,
                output: `unavailable: ${cause.message}`,
              }),
            ),
          );
        const stalledHelperState = Effect.fn("DockerDatabaseStorage.stalledHelperState")(
          function* () {
            const [inspected, logs] = yield* Effect.all(
              [
                diagnosticProbe(
                  engineCommand([
                    "inspect",
                    "--format",
                    "{{.State.Status}}\t{{.State.ExitCode}}\t{{.State.Error}}",
                    name,
                  ]),
                ),
                // `logs` relays the helper's stderr on the engine's own stderr.
                diagnosticProbe(engineCommand(["logs", "--tail", "20", name], "all")),
              ],
              { concurrency: "unbounded" },
            );
            yield* Effect.annotateCurrentSpan({
              "helper.inspect.outcome": inspected.outcome,
              "helper.logs.outcome": logs.outcome,
            });
            let state = inspected.output;
            if (inspected.outcome === "ok") {
              const [status = "", exitCode = "", engineError = ""] = inspected.output.split("\t");
              yield* Effect.annotateCurrentSpan({
                "helper.status": status,
                "helper.exit_code": Number(exitCode),
              });
              state = `${status} (exit ${exitCode})${engineError === "" ? "" : `: ${engineError}`}`;
            }
            return `helper state: ${state}\nhelper logs: ${logs.output || "(empty)"}`;
          },
        );
        const firstLine = <E>(stream: Stream.Stream<Uint8Array, E>) =>
          stream.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead);
        const attachedLine = firstLine(child.stdout).pipe(
          Effect.tap((line) =>
            Option.contains(line, "supabase-helper-ready")
              ? Effect.annotateCurrentSpan("helper.ready_source", "attach")
              : Effect.void,
          ),
        );
        /* The attach stream can drop the ready line, so the helper log is a second readiness
           source. `logs --follow` only follows a running container, so it first waits for the
           start event, which `events --since` replays even after the start. */
        const loggedReady = Effect.scoped(
          Effect.gen(function* () {
            const created = createdEpochSeconds(
              yield* engineCommand(["inspect", "--format", "{{.Created}}", name]),
            );
            if (Option.isNone(created)) return Option.none<string>();
            const startEvents = yield* options.spawner.spawn(
              ChildProcess.make(
                options.target.engine,
                [
                  ...options.target.argv,
                  "events",
                  "--since",
                  created.value,
                  "--filter",
                  `container=${name}`,
                  "--filter",
                  "event=start",
                ],
                { stdin: "ignore", stdout: "pipe", stderr: "ignore", forceKillAfter: "5 seconds" },
              ),
            );
            if (Option.isNone(yield* firstLine(startEvents.stdout))) return Option.none<string>();
            const follower = yield* options.spawner.spawn(
              ChildProcess.make(
                options.target.engine,
                [...options.target.argv, "logs", "--follow", name],
                { stdin: "ignore", stdout: "pipe", stderr: "ignore", forceKillAfter: "5 seconds" },
              ),
            );
            return yield* firstLine(follower.stdout);
          }),
        ).pipe(
          Effect.flatMap((line) =>
            Option.contains(line, "supabase-helper-ready")
              ? Effect.annotateCurrentSpan("helper.ready_source", "logs").pipe(Effect.as(line))
              : Effect.never,
          ),
          Effect.catch(() => Effect.never),
        );
        return yield* Effect.raceFirst(attachedLine, loggedReady).pipe(
          Effect.timeout("30 seconds"),
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit) &&
            Option.isSome(exit.value) &&
            exit.value.value === "supabase-helper-ready"
              ? Effect.succeed(name)
              : Effect.gen(function* () {
                  const timedOut =
                    Exit.isFailure(exit) &&
                    Option.exists(Cause.findErrorOption(exit.cause), Cause.isTimeoutError);
                  // Inspect before the kill: `--rm` removes the helper once its attach ends.
                  const state = timedOut ? yield* stalledHelperState() : "";
                  yield* child
                    .kill({ killSignal: "SIGTERM", forceKillAfter: "5 seconds" })
                    .pipe(Effect.ignore);
                  const diagnostic = yield* Fiber.join(stderr).pipe(
                    Effect.timeout("1 second"),
                    Effect.orElseSucceed(() => ""),
                  );
                  // Docker prints warnings such as a platform mismatch on `create`, so keep that
                  // output alongside what `start` wrote.
                  const tail = [createTail, diagnostic.trim(), state]
                    .filter((part) => part !== "")
                    .join("\n");
                  const reason = Exit.isFailure(exit)
                    ? Option.match(Cause.findErrorOption(exit.cause), {
                        onNone: () => Cause.pretty(exit.cause),
                        onSome: (error) =>
                          Cause.isTimeoutError(error)
                            ? "Database helper did not become ready within 30 seconds"
                            : failureMessage(error),
                      })
                    : "Database helper exited before becoming ready";
                  // Stderr can hold only warnings unless the helper exited on its own.
                  return yield* errorFor(
                    "helper",
                    Exit.isFailure(exit) && tail !== "" ? `${reason}: ${tail}` : tail || reason,
                  );
                }),
          ),
          Effect.onError(() =>
            child.kill({ killSignal: "SIGTERM", forceKillAfter: "5 seconds" }).pipe(Effect.ignore),
          ),
        );
      });
      const removeHelper = Effect.fn("DockerDatabaseStorage.removeHelper")(() =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const current = yield* Ref.get(helperId);
            if (current !== undefined) {
              const helperScope = yield* Ref.get(helperScopeRef);
              // Keep the owned identity until the remote container is gone.
              yield* removeContainer(current).pipe(
                Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                  /no such container/iu.test(cause.message) ? Effect.void : Effect.fail(cause),
                ),
                Effect.ensuring(
                  helperScope === undefined ? Effect.void : Scope.close(helperScope, Exit.void),
                ),
              );
              yield* Ref.set(helperId, undefined);
              yield* Ref.set(helperImage, undefined);
              yield* Ref.set(helperScopeRef, undefined);
              yield* Ref.set(helperCleanupPending, false);
            }
          }),
        ),
      );
      yield* Scope.addFinalizer(
        ownerScope,
        removeHelper().pipe(
          Effect.tapError((cause) => Effect.logError(cause)),
          Effect.ignore,
        ),
      );
      const imageForPin = (pin: ArtifactPin) =>
        resolveArtifact({ service: "database", pin }).pipe(
          Effect.map(({ image }) => image),
          Effect.mapError((cause) => errorFor("helper", cause)),
        );
      const acquireHelper = Effect.fn("DockerDatabaseStorage.acquireHelper")(
        (mounts: ReadonlyArray<DatabaseStorageMount>, image: string) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const current = yield* Ref.get(helperId);
              if (
                current !== undefined &&
                ((yield* Ref.get(helperCleanupPending)) || (yield* Ref.get(helperImage)) !== image)
              )
                yield* removeHelper();
              const active = yield* Ref.get(helperId);
              if (active !== undefined) return active;
              if (options.container === undefined)
                return yield* errorFor("helper", "Container runtime is unavailable");
              if (
                mounts.some(
                  (mount) => mount.source === options.cacheRoot && mount.target === "/cache",
                )
              )
                yield* options.fs
                  .makeDirectory(options.cacheRoot, { recursive: true })
                  .pipe(Effect.mapError((cause) => errorFor("helper", cause)));
              const preparedImage = yield* restore(
                options.container
                  .prepareImage(image)
                  .pipe(Effect.mapError((cause) => errorFor("helper", cause))),
              );
              const token = yield* options.crypto.uuidV4();
              const name = `supabase-db-helper-${token}`;
              // Register the owned name before remote create so interrupted startup can remove it.
              yield* Ref.set(helperId, name);
              yield* Ref.set(helperImage, image);
              const helperScope = yield* Scope.make();
              yield* Ref.set(helperScopeRef, helperScope);
              return yield* startAttachedHelper(name, mounts, preparedImage, [
                `com.supabase.instance=${options.instanceId}`,
              ]).pipe(
                Scope.provide(helperScope),
                /* A create the daemon finishes after the failure cleanup's `rm -f` would outlive
                   it, so this unique name is removed again on shutdown. */
                Effect.tapError(() =>
                  Scope.addFinalizer(
                    ownerScope,
                    removeContainer(name).pipe(
                      Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                        missingContainer(cause.message) ? Effect.void : Effect.logError(cause),
                      ),
                    ),
                  ),
                ),
              );
            }),
          ),
      );

      const missingContainer = (message: string) => /no such (?:container|object)/iu.test(message);
      // The engine refused the exec, so the script never ran.
      const helperUnavailable = (message: string) =>
        missingContainer(message) || /is not running/iu.test(message);
      // The helper died under the exec, so the script may have partly run.
      const lostDuringExec = (message: string) => /^Helper \S+ stopped during exec:/u.test(message);
      /* Every helper script reports its own failures on stderr, so a silent non-zero exit from a
         helper that has stopped means the engine lost the exec. */
      const execInHelper = Effect.fn("DockerDatabaseStorage.execInHelper")(
        (id: string, command: string) =>
          engineCommand(["exec", id, "/bin/sh", "-c", command]).pipe(
            Effect.catchTag("DockerDatabaseStorageError", (cause) =>
              /^Container engine exited with \d+$/u.test(cause.message)
                ? engineCommand(["inspect", "--format", "{{.State.Running}}", id]).pipe(
                    Effect.map((running) => running === "true"),
                    Effect.catchTag("DockerDatabaseStorageError", (inspectCause) =>
                      missingContainer(inspectCause.message)
                        ? Effect.succeed(false)
                        : Effect.fail(cause),
                    ),
                    Effect.tap((running) => Effect.annotateCurrentSpan("helper.lost", !running)),
                    Effect.flatMap((running) =>
                      Effect.fail(
                        running
                          ? cause
                          : errorFor(
                              "engine",
                              `Helper ${id} stopped during exec: ${cause.message}`,
                            ),
                      ),
                    ),
                  )
                : Effect.fail(cause),
            ),
          ),
      );
      const volumeHelperKey = (
        mounts: ReadonlyArray<DatabaseStorageMount>,
        image: string,
      ): string | undefined => {
        if (options.helpers === undefined) return undefined;
        if (mounts.length === 0 || mounts.some((mount) => (mount.type ?? "bind") !== "volume"))
          return undefined;
        return `${image}\0${mounts
          .map(
            (mount) =>
              `${mount.source}\0${mount.target}\0${mount.volumeSubpath ?? ""}\0${mount.readOnly ? "ro" : "rw"}`,
          )
          .sort()
          .join("\n")}`;
      };
      const closeSharedHelper = (id: string) =>
        removeContainer(id).pipe(
          Effect.catchTag("DockerDatabaseStorageError", (cause) =>
            missingContainer(cause.message) ? Effect.void : Effect.fail(cause),
          ),
          Effect.asVoid,
        );
      // Clear a helper left behind by an earlier failed close from this owner.
      const openSharedHelper = Effect.fn("DockerDatabaseStorage.openSharedHelper")(function* (
        mounts: ReadonlyArray<DatabaseStorageMount>,
        key: string,
        image: string,
        ownerId: string,
      ) {
        const name = `supabase-db-helper-${(yield* hash(`${ownerId}\0${key}`)).slice(0, 32)}`;
        yield* closeSharedHelper(name);
        if (options.container === undefined)
          return yield* errorFor("helper", "Container runtime is unavailable");
        const preparedImage = yield* options.container
          .prepareImage(image)
          .pipe(Effect.mapError((cause) => errorFor("helper", cause)));
        return yield* Effect.uninterruptible(
          startAttachedHelper(name, mounts, preparedImage, ["com.supabase.stack-helper=volume"]),
        ).pipe(Effect.onError(() => closeSharedHelper(name).pipe(Effect.catch(Effect.logError))));
      });
      /** Runs one helper script; `replayLostExec` is only safe for scripts that can run twice. */
      const runHelper = Effect.fn("DockerDatabaseStorage.helper")((
        command: string,
        mounts: ReadonlyArray<DatabaseStorageMount>,
        pin: ArtifactPin,
        { replayLostExec = true }: { readonly replayLostExec?: boolean } = {},
      ): Effect.Effect<string, DockerDatabaseStorageError> => {
        const replayable = (message: string) =>
          helperUnavailable(message) || (replayLostExec && lostDuringExec(message));
        const cleanupAfterFailure = Effect.gen(function* () {
          if ((yield* Ref.get(helperId)) === undefined) return;
          yield* Ref.set(helperCleanupPending, true);
          yield* removeHelper();
        });
        return imageForPin(pin).pipe(
          Effect.flatMap((image) => {
            const sharedKey = volumeHelperKey(mounts, image);
            if (sharedKey !== undefined && options.helpers !== undefined) {
              const helpers = options.helpers;
              const exec = (id: string) => execInHelper(id, command);
              const open = openSharedHelper(mounts, sharedKey, image, helpers.ownerId);
              return helpers.use(sharedKey, open, closeSharedHelper, exec).pipe(
                Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                  helperUnavailable(cause.message) || lostDuringExec(cause.message)
                    ? helpers
                        .drop(sharedKey)
                        .pipe(
                          Effect.andThen(
                            replayable(cause.message)
                              ? helpers.use(sharedKey, open, closeSharedHelper, exec)
                              : Effect.fail(cause),
                          ),
                        )
                    : Effect.fail(cause),
                ),
                Effect.mapError((cause) => errorFor("helper", cause)),
              );
            }
            const operation = Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const id = yield* restore(acquireHelper(mounts, image));
                return yield* restore(execInHelper(id, command));
              }).pipe(
                // oxlint-disable-next-line effecttsgo/on-exit-failure-to-on-error -- cleanupAfterFailure can fail and that failure must surface; onError cleanup cannot fail
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) ? Effect.uninterruptible(cleanupAfterFailure) : Effect.void,
                ),
                Effect.mapError((cause) => errorFor("mount", cause)),
              ),
            );
            return operationLock.withPermit(operation).pipe(
              Effect.retry({ times: 1, while: (cause) => replayable(cause.message) }),
              Effect.mapError((cause) => errorFor("helper", cause)),
            );
          }),
        );
      });

      const getMarker = Effect.gen(function* () {
        const marker = yield* options.fs
          .readFileString(markerPath)
          .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Marker))));
        return yield* validateMarker(marker);
      });
      const getMarkerIfPresent = Effect.gen(function* () {
        const present = yield* options.fs
          .exists(markerPath)
          .pipe(Effect.mapError((cause) => errorFor("marker", cause)));
        return present ? Option.some(yield* getMarker) : Option.none<Marker>();
      });
      // The in-memory resolution from `selected`, kept for the instance's lifetime across sleeps and
      // generations once resolved, independent of the on-disk marker: a marker deleted after
      // resolution must not hide a namespace this process still knows it owns.
      const resolvedFromMemory = Ref.get(selectedCache);
      const getMarkerForRemoval = Effect.gen(function* () {
        const cached = yield* resolvedFromMemory;
        if (cached !== undefined) return Option.some(cached);
        const existing = yield* getMarkerIfPresent;
        if (Option.isSome(existing) && options.runtime !== "native") {
          yield* selected;
          return Option.some(yield* getMarker);
        }
        return existing;
      });
      /**
       * Destroy tolerates a missing volume by design (`validateDockerMarkerIdentity` plus its own
       * volume-existence check below), so this skips `selected`'s stricter resolution and only adds
       * the in-memory shortcut on top of the existing on-disk read. `validated` tells the caller
       * whether `selected` already confirmed this identity in memory: a live owner's cleanup must
       * not then re-derive it from the filesystem (`realPath(stateRoot)` in
       * `validateDockerMarkerIdentity`), only a new owner discovering from disk needs that check.
       */
      const getMarkerForDestroy = Effect.gen(function* () {
        const cached = yield* resolvedFromMemory;
        if (cached !== undefined) return { marker: Option.some(cached), validated: true as const };
        return { marker: yield* getMarkerIfPresent, validated: false as const };
      });
      const readyMarkerPath = options.path.join(options.instanceRoot, databaseReadyMarkerFile);
      // The host owns this file; a helper's bind-mount view can still list it after the host
      // removes it, which makes the helper's unlink fail.
      const removeReadyMarker = options.fs
        .remove(readyMarkerPath, { force: true })
        .pipe(Effect.mapError((cause) => errorFor("reset", cause)));
      // Forgotten after the data, so a crash leaves the record at least as new as the data.
      const removeWriters = removeSchemaWriters(
        options.fs,
        options.path,
        options.instanceRoot,
      ).pipe(Effect.mapError((cause) => errorFor("reset", cause)));
      /** Unmarked data cannot start, so removal is its only in-product recovery. */
      const removeUnmarkedData = (
        pin: ArtifactPin,
        { checkpoints }: { readonly checkpoints: boolean },
      ) =>
        Effect.gen(function* () {
          const removeCheckpoints =
            checkpoints &&
            (yield* options.fs
              .exists(options.path.join(options.instanceRoot, instanceSnapshotsDirectory))
              .pipe(Effect.mapError((cause) => errorFor("data", cause))));
          if (!removeCheckpoints && !(yield* hasUnmarkedData)) return;
          yield* runHelper(
            `set -eu; rm -rf /instance/data /instance/.supabase-restore${removeCheckpoints ? ` ${shellQuote(`/instance/${instanceSnapshotsDirectory}`)}` : ""}`,
            [{ source: options.instanceRoot, target: "/instance", readOnly: false }],
            pin,
          );
          yield* removeReadyMarker;
          yield* removeDatabaseIdentity(options.fs, options.path, options.instanceRoot).pipe(
            Effect.mapError((cause) => errorFor("reset", cause)),
          );
          yield* removeWriters;
        });
      const writeMarker = (marker: Marker) =>
        encodeMarker(marker).pipe(Effect.flatMap((encoded) => publishMarker(encoded)));
      const checkInitialized = Effect.fnUntraced(function* (pin: ArtifactPin) {
        const mismatch = databaseIdentityMismatch(
          options.stackId,
          yield* readDatabaseIdentity(options.fs, options.path, options.instanceRoot),
          pin.upstreamVersion,
        );
        if (mismatch !== undefined) return yield* errorFor("prepare", mismatch);
      });
      const recordIdentity = (pin: ArtifactPin) =>
        recordDatabaseIdentity(
          options.fs,
          options.path,
          options.instanceRoot,
          databaseIdentity(pin.upstreamVersion),
        );
      const setup = Effect.fn("DockerDatabaseStorage.prepare")((pin: ArtifactPin) =>
        Effect.gen(function* () {
          yield* selected;
          const marker = yield* getMarker;
          if (marker.backend === "host") {
            const data = options.path.join(options.instanceRoot, "data");
            if (marker.initialized) {
              if (!(yield* options.fs.exists(data)))
                return yield* errorFor("prepare", "Initialized database data is missing");
              yield* runHelper(
                "set -eu; if [ ! -f /instance/data/PG_VERSION ]; then echo 'Initialized PostgreSQL data is missing PG_VERSION' >&2; exit 1; fi; cat /instance/data/PG_VERSION",
                [
                  { source: options.instanceRoot, target: "/instance", readOnly: false },
                  { source: options.cacheRoot, target: "/cache", readOnly: false },
                ],
                pin,
              );
              yield* checkInitialized(pin);
            } else if (yield* options.fs.exists(data)) {
              // An interrupted first start can leave initdb output behind without readiness.
              const major = yield* runHelper(
                "set -eu; if [ -f /instance/data/PG_VERSION ]; then cat /instance/data/PG_VERSION; fi",
                [{ source: options.instanceRoot, target: "/instance", readOnly: false }],
                pin,
              );
              if (major.trim() !== "") yield* checkInitialized(pin);
              else yield* recordIdentity(pin);
            } else {
              yield* options.fs.makeDirectory(data, { recursive: true, mode: 0o700 });
              yield* recordIdentity(pin);
            }
            return;
          }
          const store = `/store/${marker.namespace}`;
          const cache = `/store/${marker.cacheNamespace}`;
          if (marker.initialized) {
            yield* runHelper(
              `set -eu; if [ ! -f ${shellQuote(`${store}/data/PG_VERSION`)} ]; then echo 'Initialized PostgreSQL data is missing PG_VERSION' >&2; exit 1; fi; cat ${shellQuote(`${store}/data/PG_VERSION`)}`,
              [{ source: marker.volume ?? "", target: "/store", readOnly: false, type: "volume" }],
              pin,
            );
            yield* checkInitialized(pin);
          } else {
            const major = yield* runHelper(
              `set -eu; if [ -f ${shellQuote(`${store}/data/PG_VERSION`)} ]; then cat ${shellQuote(`${store}/data/PG_VERSION`)}; fi; mkdir -p ${shellQuote(`${store}/data`)} ${shellQuote(`${cache}/entries`)} ${shellQuote(`${cache}/stages`)}; chown -R 100:101 ${shellQuote(`${store}/data`)}`,
              [{ source: marker.volume ?? "", target: "/store", readOnly: false, type: "volume" }],
              pin,
            );
            if (major.trim() !== "") yield* checkInitialized(pin);
            else yield* recordIdentity(pin);
          }
        }).pipe(Effect.mapError((cause) => errorFor("prepare", cause))),
      );
      const majorVersion = (version: string) => version.split(".")[0] ?? version;

      const mount = (_pin: ArtifactPin) =>
        selected.pipe(
          Effect.andThen(getMarker),
          Effect.map((marker) =>
            marker.backend === "docker"
              ? {
                  source: marker.volume ?? "",
                  target: "/var/lib/postgresql/data",
                  readOnly: false,
                  type: "volume" as const,
                  volumeSubpath: `${marker.namespace}/data`,
                }
              : {
                  source: options.path.join(options.instanceRoot, "data"),
                  target: "/var/lib/postgresql/data",
                  readOnly: false,
                },
          ),
          Effect.mapError((cause) => errorFor("mount", cause)),
        );
      const needsDataChown = getMarker.pipe(
        Effect.map((marker) => marker.backend === "host"),
        Effect.mapError((cause) => errorFor("marker", cause)),
      );
      const markInitialized = Effect.fn("DockerDatabaseStorage.markInitialized")(
        (pin: ArtifactPin) =>
          Effect.gen(function* () {
            const marker = yield* getMarker;
            if (marker.backend === "docker") {
              const versionFile = `/store/${marker.namespace}/data/PG_VERSION`;
              yield* runHelper(
                `set -eu; if [ ! -f ${shellQuote(versionFile)} ]; then echo 'Database readiness requires PG_VERSION' >&2; exit 1; fi; actual=$(cat ${shellQuote(versionFile)}); if [ "$actual" != ${shellQuote(majorVersion(pin.upstreamVersion))} ]; then echo 'Database PostgreSQL major does not match requested version' >&2; exit 1; fi`,
                snapshotPaths(marker).mounts,
                pin,
              );
            }
            yield* writeMarker({ ...marker, initialized: true });
          }).pipe(Effect.mapError((cause) => errorFor("ready", cause))),
      );
      const removeData = Effect.fn("DockerDatabaseStorage.removeData")((pin: ArtifactPin) =>
        Effect.gen(function* () {
          const markerOption = yield* getMarkerForRemoval;
          if (Option.isNone(markerOption))
            return yield* removeUnmarkedData(pin, { checkpoints: false });
          const marker = markerOption.value;
          if (marker.backend === "host") {
            yield* runHelper(
              `set -eu; rm -rf /instance/data /instance/.supabase-restore; mkdir -p /instance/data; chown 100:101 /instance/data`,
              snapshotPaths(marker).mounts,
              pin,
            );
          } else {
            yield* runHelper(
              `set -eu; rm -rf ${shellQuote(`/store/${marker.namespace}/data`)}; mkdir -p ${shellQuote(`/store/${marker.namespace}/data`)}; chown 100:101 ${shellQuote(`/store/${marker.namespace}/data`)}`,
              [{ source: marker.volume ?? "", target: "/store", readOnly: false, type: "volume" }],
              pin,
            );
          }
          yield* removeReadyMarker;
          yield* removeDatabaseIdentity(options.fs, options.path, options.instanceRoot).pipe(
            Effect.mapError((cause) => errorFor("reset", cause)),
          );
          yield* removeWriters;
          yield* writeMarker({ ...marker, initialized: false });
        }).pipe(Effect.mapError((cause) => errorFor("reset", cause))),
      );
      const destroyData = Effect.fn("DockerDatabaseStorage.destroyData")((pin: ArtifactPin) =>
        Effect.gen(function* () {
          const { marker: markerOption, validated } = yield* getMarkerForDestroy;
          if (Option.isNone(markerOption)) {
            yield* removeUnmarkedData(pin, { checkpoints: true });
            return yield* removeHelper();
          }
          const marker = markerOption.value;
          if (marker.backend === "host") {
            yield* runHelper(
              `set -eu; rm -rf /instance/data /instance/.supabase-restore ${shellQuote(`/instance/${instanceSnapshotsDirectory}`)}`,
              snapshotPaths(marker).mounts,
              pin,
            );
            yield* removeReadyMarker;
            yield* removeHelper();
          } else {
            // Memory-sourced identities were already validated by `selected` when first resolved;
            // only a marker discovered fresh from disk (a new owner recovering) needs this check.
            if (!validated) yield* validateDockerMarkerIdentity(marker);
            if (marker.volume === undefined)
              return yield* errorFor("destroy", "Recorded Docker storage volume is missing");
            const volumeExists = yield* engineCommand(["volume", "inspect", marker.volume]).pipe(
              Effect.as(true),
              Effect.catchTag("DockerDatabaseStorageError", (cause) =>
                /no such volume/iu.test(cause.message) ? Effect.succeed(false) : Effect.fail(cause),
              ),
            );
            if (volumeExists)
              yield* runHelper(
                `set -eu; rm -rf ${shellQuote(`/store/${marker.namespace}`)}`,
                [{ source: marker.volume, target: "/store", readOnly: false, type: "volume" }],
                pin,
              );
            yield* removeHelper();
          }
        }).pipe(Effect.mapError((cause) => errorFor("destroy", cause))),
      );
      const snapshotPaths = (marker: Marker) =>
        marker.backend === "docker"
          ? {
              root: `/store/${marker.cacheNamespace}`,
              source: `/store/${marker.namespace}/data`,
              mounts: [
                {
                  source: marker.volume ?? "",
                  target: "/store",
                  readOnly: false,
                  type: "volume" as const,
                },
              ],
            }
          : {
              root: `/cache/stack-database-snapshots-helper/${marker.cacheNamespace}`,
              source: "/instance/data",
              mounts: [
                { source: options.instanceRoot, target: "/instance", readOnly: false as const },
                { source: options.cacheRoot, target: "/cache", readOnly: false as const },
              ],
            };
      const snapshots = (store: Marker, pin: ArtifactPin) => {
        const paths = snapshotPaths(store);
        const host = store.backend === "host";
        const instanceSnapshotRoot = host
          ? `/instance/${instanceSnapshotsDirectory}`
          : `/store/${store.namespace}/snapshots`;
        // A replayed snapshot program would find its own partial output and fail misleadingly.
        const exec = (script: string) =>
          runHelper(script, paths.mounts, pin, { replayLostExec: false });
        return makeSnapshotStore({
          backends: {
            cache: makeDockerSnapshotBackend({
              lockFile: options.path.join(
                options.cacheRoot,
                "stack-database-snapshots",
                "locks",
                `${host ? "host" : (store.volume ?? "volume")}-${store.cacheNamespace}.sqlite`,
              ),
              root: paths.root,
              data: paths.source,
              restoreStages: host ? "/instance/.supabase-restore" : `${paths.root}/stages`,
              // Host-backed snapshots stay removable by the host user; restored data belongs
              // to the database user.
              ...(host
                ? {
                    adoptOwner: "100:101",
                    epilogue: `owner=$(/usr/bin/busybox stat -c "%u:%g" /cache); /usr/bin/busybox mkdir -p /cache/stack-database-snapshots-helper; /usr/bin/busybox chown "$owner" /cache/stack-database-snapshots-helper; /usr/bin/busybox chown -R "$owner" ${shellQuote(paths.root)}`,
                  }
                : {}),
              exec,
            }),
            // Instance snapshots live beside the instance data, so destroying it removes them.
            instance: makeDockerSnapshotBackend({
              lockFile: options.path.join(
                options.instanceRoot,
                instanceSnapshotsDirectory,
                "lock.sqlite",
              ),
              root: instanceSnapshotRoot,
              data: paths.source,
              restoreStages: host
                ? "/instance/.supabase-restore"
                : `${instanceSnapshotRoot}/stages`,
              ...(host ? { adoptOwner: "100:101" } : {}),
              exec,
            }),
          },
          instanceRoot: options.instanceRoot,
          runtime: options.runtime,
          version: pin.upstreamVersion,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, options.fs),
          Effect.provideService(Path.Path, options.path),
          Effect.provideService(SecureRandom.SecureRandom, options.crypto),
          Effect.provideService(Digest.Digest, options.digest),
        );
      };
      const saveSnapshot = Effect.fn("DockerDatabaseStorage.saveSnapshot")(
        (pin: ArtifactPin, key: string, scope: SnapshotScope = "cache") =>
          Effect.gen(function* () {
            yield* selected;
            const store = yield* getMarker;
            if (!store.initialized)
              return yield* errorFor("snapshot", "Database is not initialized");
            yield* (yield* snapshots(store, pin)).saveSnapshot(key, scope);
          }).pipe(Effect.mapError((cause) => errorFor("snapshot", cause))),
      );
      const restoreSnapshot = Effect.fn("DockerDatabaseStorage.restoreSnapshot")(
        (pin: ArtifactPin, key: string, scope: SnapshotScope = "cache") =>
          Effect.gen(function* () {
            yield* selected;
            const store = yield* getMarker;
            if (!(yield* (yield* snapshots(store, pin)).restoreSnapshot(key, scope))) return false;
            yield* writeMarker({ ...store, initialized: true });
            return true;
          }).pipe(Effect.mapError((cause) => errorFor("snapshot", cause))),
      );
      return {
        prepare: setup,
        needsDataChown,
        mount,
        markInitialized,
        removeData,
        destroyData,
        saveSnapshot,
        restoreSnapshot,
      };
    }),
);
