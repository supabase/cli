import { Effect, FileSystem, Layer, Option, Path, Schedule } from "effect";
import { Digest } from "effect/crypto";
import * as Net from "node:net";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import {
  DebugFlag,
  ExperimentalFlag,
  NetworkIdFlag,
  resolveDebugWithProjectEnv,
} from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import { CliConfigValues } from "../../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { DockerRun } from "../../../command-internal/docker-run.service.ts";
import { toPostgresURL } from "../../../command-internal/postgres-url.ts";
import {
  buildLocalDbContainerInputs,
  type LocalDbContainerInputs,
} from "../../../command-internal/db-bootstrap/local-container-inputs.ts";
import { waitForPostgresReady } from "../../../command-internal/db-bootstrap/health-check.ts";
import {
  acquireShadowDatabase,
  peekShadowBaseline,
  type ShadowAcquiredHandle,
  type ShadowBaselinePeek,
  type ShadowCacheOpts,
} from "../../../command-internal/db-bootstrap/shadow-cache.ts";
import {
  bufferedShadowOutput,
  resolvePlanShadowStrategy,
  runPlanShadowProvisions,
} from "./pgdelta-next-shadow.plan.ts";
import {
  memoizeSuccess,
  migrateNextShadowDatabase,
  removeShadowDatabase,
  shadowConnConfig,
  shadowRunInputFromLocalContainerInputs,
  setupShadowDatabase,
} from "../../../command-internal/db-bootstrap/shadow-database.ts";
import { ChildProcessSpawner } from "effect/process";
import type { ChildProcessSpawner as ChildProcessSpawnerType } from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";

import {
  PgDeltaNextShadow,
  type PgDeltaNextMigrationsShadow,
  type PgDeltaNextPlanShadows,
  type PgDeltaNextShadowInput,
} from "./pgdelta-next-shadow.service.ts";
import { DeclarativeShadowDbError } from "./pgdelta.errors.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import {
  stackAcquireShadowDatabase,
  stackShadowRuntime,
  stackMigrateShadow,
} from "../../../command-internal/stack-shadow.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import { stackCatalogSetupLayer } from "../../../command-internal/stack-catalog-setup.ts";
import { captureStackSelectorFlags } from "../../../command-internal/stack-target.ts";

const allocateFreeHostPort = Effect.callback<Option.Option<number>>((resume) => {
  const server = Net.createServer();
  const onError = () => resume(Effect.succeedNone);
  server.once("error", onError);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port > 0 ? Option.some(port) : Option.none())));
  });
  return Effect.sync(() => {
    server.removeListener("error", onError);
    if (server.listening) server.close();
  });
});

const nextShadowError = (cause: unknown) =>
  cause instanceof DeclarativeShadowDbError
    ? cause
    : new DeclarativeShadowDbError({
        message:
          typeof cause === "object" &&
          cause !== null &&
          typeof Reflect.get(cause, "message") === "string"
            ? String(Reflect.get(cause, "message"))
            : String(cause),
        ...(typeof cause === "object" &&
        cause !== null &&
        Reflect.get(cause, "reason") === "docker_daemon"
          ? { docker: "daemon" as const }
          : {}),
        ...(typeof cause === "object" &&
        cause !== null &&
        "suggestion" in cause &&
        typeof cause.suggestion === "string"
          ? { suggestion: cause.suggestion }
          : {}),
      });

interface NativeShadowInput {
  readonly spawner: ChildProcessSpawnerType["Service"];
  readonly localInputs: LocalDbContainerInputs;
  readonly base: ReturnType<typeof shadowRunInputFromLocalContainerInputs>;
}

interface NativeShadowBase {
  readonly localInputs: LocalDbContainerInputs;
  readonly image: string;
}

interface ProvisionedMigrationsShadow extends PgDeltaNextMigrationsShadow {
  readonly snapshotKey: string | undefined;
}

interface ProvisionedDeclarativeShadow {
  readonly declarativeUrl: string;
  readonly restoredFromPgDataSnapshot: boolean;
  readonly snapshotKey: string | undefined;
}

/**
 * Bypass pg-delta's same-database guard when both shadows share one snapshot key and the
 * declarative side was restored from that tar — a cold-exported migrations handle is still
 * that tar's lineage.
 */
export function allowSameDatabaseIdentityForPlanShadows(opts: {
  readonly declarativeRestoredFromPgDataSnapshot: boolean;
  readonly sameSnapshotKey: boolean;
}): boolean {
  return opts.declarativeRestoredFromPgDataSnapshot && opts.sameSnapshotKey;
}

const setupRunInput = (input: NativeShadowInput, handle: ShadowAcquiredHandle) => ({
  fs: input.base.fs,
  path: input.base.path,
  workdir: input.base.workdir,
  projectId: input.base.projectId,
  container: handle.containerId,
  networkId: input.base.networkId,
  connConfig: shadowConnConfig(input.base),
  setup: input.base.setup,
});

/** Scoped, native TypeScript shadow orchestration for pg-delta next. */
export const pgDeltaNextShadowLayer = Layer.effect(
  PgDeltaNextShadow,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Digest.Digest;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeInfo = yield* RuntimeInfo;
    const networkIdFlag = yield* NetworkIdFlag;
    const debugFlag = yield* DebugFlag;
    const experimentalFlag = yield* ExperimentalFlag;
    const cliArgs = yield* CliArgs;
    const output = yield* Output;
    const docker = yield* DockerRun;
    const dbConnection = yield* DbConnection;
    const httpClient = yield* HttpClient.HttpClient;
    const cliSettings = yield* CommandSettings;
    const stackApi = yield* StackApi;
    const cliConfigValues = yield* CliConfigValues;

    const runtimeWith = (outputService: typeof Output.Service) => {
      const deps = Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, fs),
        Layer.succeed(Path.Path, path),
        Layer.succeed(Digest.Digest, crypto),
        Layer.succeed(DebugFlag, debugFlag),
        Layer.succeed(ExperimentalFlag, experimentalFlag),
        Layer.succeed(NetworkIdFlag, networkIdFlag),
        Layer.succeed(CliArgs, cliArgs),
        Layer.succeed(Output, outputService),
        Layer.succeed(RuntimeInfo, runtimeInfo),
        Layer.succeed(DockerRun, docker),
        Layer.succeed(DbConnection, dbConnection),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(CommandSettings, cliSettings),
        Layer.succeed(StackApi, stackApi),
        Layer.succeed(CliConfigValues, cliConfigValues),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return stackCatalogSetupLayer.pipe(Layer.provideMerge(deps));
    };
    const runtime = runtimeWith(output);

    const nextPort = (excluded?: number) =>
      allocateFreeHostPort.pipe(
        Effect.flatMap((candidate) =>
          Option.isSome(candidate) && candidate.value !== excluded
            ? Effect.succeed(candidate.value)
            : Effect.fail(
                new DeclarativeShadowDbError({
                  message:
                    excluded === undefined
                      ? "failed to allocate a host port for pg-delta shadow database"
                      : `failed to allocate a host port distinct from ${excluded}`,
                }),
              ),
        ),
        Effect.retry(Schedule.recurs(9)),
      );

    const buildNativeBase = (request: PgDeltaNextShadowInput) =>
      Effect.gen(function* () {
        const debug = yield* resolveDebugWithProjectEnv(request.toml.projectEnv);
        const localInputs = yield* buildLocalDbContainerInputs(
          spawner,
          request.context.cwd,
          networkIdFlag,
          runtimeInfo.platform,
          debug,
          request.projectRef,
        );
        const image =
          (yield* currentStackBackend).kind === "stack"
            ? "stack-ephemeral"
            : yield* localInputs.resolvePostgresImage;
        // One JWKS memo shared by every input built from this base: `provisionPlan`'s two
        // shadows must hash identical JWKS bytes or their snapshot keys can never match.
        return {
          localInputs: {
            ...localInputs,
            setup: { ...localInputs.setup, jwks: memoizeSuccess(localInputs.setup.jwks) },
          },
          image,
        } satisfies NativeShadowBase;
      }).pipe(Effect.provide(runtime));

    const buildNativeInput = (
      request: PgDeltaNextShadowInput,
      built: NativeShadowBase,
      port: number,
    ): NativeShadowInput => ({
      spawner,
      localInputs: built.localInputs,
      base: shadowRunInputFromLocalContainerInputs(
        built.localInputs,
        built.image,
        { ...request.toml, shadowPort: port },
        fs,
        path,
      ),
    });

    /**
     * Cache-aware acquire, released when the current scope closes — next returns a URL the
     * engine keeps using after provision, so this cannot be `withShadowDatabase`
     * (that wrapper removes the container when `use` returns).
     */
    const acquireShadow = (input: NativeShadowInput, opts: ShadowCacheOpts) =>
      Effect.acquireRelease(acquireShadowDatabase(input.spawner, input.base, opts), (handle) =>
        removeShadowDatabase(input.spawner, handle.containerId).pipe(
          Effect.provideService(Output, output),
        ),
      );

    const awaitShadowReady = (input: NativeShadowInput, handle: ShadowAcquiredHandle) =>
      waitForPostgresReady(input.spawner, handle.containerId, shadowConnConfig(input.base), {
        timeoutSeconds: input.base.healthTimeoutSeconds,
        image: input.base.image,
      });

    const provisionMigrations = (
      input: NativeShadowInput,
      opts: ShadowCacheOpts,
      onBaselineSeam: Effect.Effect<void> = Effect.void,
    ) =>
      Effect.gen(function* () {
        const handle = yield* acquireShadow(input, opts);
        // Baseline-handoff waits on `onBaselineSeam` before warm-restoring the declarative
        // shadow. A snapshot-cold handle reaches that seam when its export publishes the tar;
        // any other handle (warm-raced or uncached) never snapshots, so signal immediately.
        const seamWillRun = handle.snapshotRequired && !handle.baselinePresent;
        const seamHandle: ShadowAcquiredHandle = seamWillRun
          ? {
              ...handle,
              snapshotBaseline: (setup) =>
                handle.snapshotBaseline(setup).pipe(Effect.ensuring(onBaselineSeam)),
            }
          : handle;
        if (!seamWillRun) yield* onBaselineSeam;
        yield* awaitShadowReady(input, seamHandle);
        const setup = setupRunInput(input, seamHandle);
        yield* migrateNextShadowDatabase(input.spawner, setup, seamHandle);
        return {
          migrationsUrl: toPostgresURL(setup.connConfig),
          snapshotKey: seamHandle.snapshotKey,
        } satisfies ProvisionedMigrationsShadow;
      }).pipe(Effect.provide(runtime), Effect.mapError(nextShadowError));

    const provisionDeclarative = (
      input: NativeShadowInput,
      opts: ShadowCacheOpts,
      outputService: typeof Output.Service = output,
    ) =>
      Effect.gen(function* () {
        const handle = yield* acquireShadow(input, opts);
        yield* awaitShadowReady(input, handle);
        const setup = setupRunInput(input, handle);
        yield* setupShadowDatabase(input.spawner, setup, { webhooks: "disabled" }, handle);
        return {
          declarativeUrl: toPostgresURL(setup.connConfig),
          restoredFromPgDataSnapshot: handle.baselinePresent,
          snapshotKey: handle.snapshotKey,
        } satisfies ProvisionedDeclarativeShadow;
      }).pipe(Effect.provide(runtimeWith(outputService)), Effect.mapError(nextShadowError));

    // Both shadows of one plan share a runtime, so the engines are probed at most once.
    const provideStackSelector = yield* captureStackSelectorFlags;
    const shadowRuntime = yield* Effect.cached(provideStackSelector(stackShadowRuntime));
    const stackAcquire = (input: NativeShadowInput, opts: ShadowCacheOpts, migrations = false) =>
      Effect.gen(function* () {
        return yield* stackAcquireShadowDatabase(input.base, {
          runtime: yield* shadowRuntime,
          ...(opts.webhooks === undefined ? {} : { webhooks: opts.webhooks }),
          ...(opts.bypassCache === true ? { bypassCache: true } : {}),
          ...(migrations ? { migrations: true } : {}),
        }).pipe(provideStackSelector);
      });

    /* Only declarative planning reuses derived shadows; `db diff --from migrations` replays. */
    const stackProvisionMigrations = (
      input: NativeShadowInput,
      opts: ShadowCacheOpts,
      migrations = false,
    ) =>
      Effect.gen(function* () {
        const handle = yield* stackAcquire(input, opts, migrations);
        yield* stackMigrateShadow(handle, input.base);
        return {
          migrationsUrl: handle.url,
          snapshotKey: handle.snapshotKey,
        } satisfies ProvisionedMigrationsShadow;
      }).pipe(Effect.provide(runtime), Effect.mapError(nextShadowError));

    const stackProvisionDeclarative = (input: NativeShadowInput, opts: ShadowCacheOpts) =>
      Effect.gen(function* () {
        const handle = yield* stackAcquire(input, opts);
        return {
          declarativeUrl: handle.url,
          restoredFromPgDataSnapshot: handle.restoredFromSnapshot,
          snapshotKey: handle.snapshotKey,
        } satisfies ProvisionedDeclarativeShadow;
      }).pipe(Effect.provide(runtime), Effect.mapError(nextShadowError));

    const cacheOpts = (
      opts: PgDeltaNextShadowInput,
      webhooks: NonNullable<ShadowCacheOpts["webhooks"]>,
    ): ShadowCacheOpts => ({
      webhooks,
      ...(opts.bypassCache === true ? { bypassCache: true } : {}),
    });

    return PgDeltaNextShadow.of({
      provisionMigrations: Effect.fn("PgDeltaNextShadow.provisionMigrations")(function* (opts) {
        const backend = yield* currentStackBackend;
        const port = backend.kind === "stack" ? 0 : yield* nextPort();
        const built = yield* buildNativeBase(opts);
        const input = buildNativeInput(opts, built, port);
        return backend.kind === "stack"
          ? yield* stackProvisionMigrations(input, cacheOpts(opts, "config"))
          : yield* provisionMigrations(input, cacheOpts(opts, "config"));
      }, Effect.mapError(nextShadowError)),
      provisionPlan: Effect.fn("PgDeltaNextShadow.provisionPlan")(function* (opts) {
        const backend = yield* currentStackBackend;
        const migrationsPort = backend.kind === "stack" ? 0 : yield* nextPort();
        const declarativePort = backend.kind === "stack" ? 0 : yield* nextPort(migrationsPort);
        const built = yield* buildNativeBase(opts);
        const migrationsInput = buildNativeInput(opts, built, migrationsPort);
        const declarativeInput = buildNativeInput(opts, built, declarativePort);
        yield* Effect.annotateCurrentSpan({ "stack.backend": backend.kind });
        if (backend.kind === "stack") {
          const migrations = yield* stackProvisionMigrations(
            migrationsInput,
            cacheOpts(opts, "config"),
            true,
          );
          const declarative = yield* stackProvisionDeclarative(
            declarativeInput,
            cacheOpts(opts, "disabled"),
          );
          return {
            migrationsUrl: migrations.migrationsUrl,
            declarativeUrl: declarative.declarativeUrl,
            allowSameDatabaseIdentity: allowSameDatabaseIdentityForPlanShadows({
              declarativeRestoredFromPgDataSnapshot: declarative.restoredFromPgDataSnapshot,
              sameSnapshotKey:
                migrations.snapshotKey !== undefined &&
                migrations.snapshotKey === declarative.snapshotKey,
            }),
          } satisfies PgDeltaNextPlanShadows;
        }
        const [migrationsPeek, declarativePeek] = yield* Effect.all([
          peekShadowBaseline(migrationsInput.base, cacheOpts(opts, "config")),
          peekShadowBaseline(declarativeInput.base, cacheOpts(opts, "disabled")),
        ]);
        const withPeek = (cache: ShadowCacheOpts, peek: ShadowBaselinePeek): ShadowCacheOpts =>
          peek.state === "uncachable" ? cache : { ...cache, precomputedKeyInputs: peek.keyInputs };
        const strategy = resolvePlanShadowStrategy(migrationsPeek, declarativePeek);
        yield* Effect.annotateCurrentSpan({ "shadow.plan_strategy": strategy });
        // Peeked inputs are reused only when acquire immediately follows peek: always for
        // migrations, only under `parallel` for declarative. Delayed declarative acquires
        // re-resolve so a mid-run `roles.sql` edit can't publish under a stale key — identity
        // still comes from the acquired handles' snapshot keys, so this can't lie about lineage.
        const migrationsOpts = withPeek(cacheOpts(opts, "config"), migrationsPeek);
        const declarativeOpts =
          strategy === "parallel"
            ? withPeek(cacheOpts(opts, "disabled"), declarativePeek)
            : cacheOpts(opts, "disabled");
        const buffered =
          strategy === "sequential" ? undefined : yield* bufferedShadowOutput(output);
        const provisions = runPlanShadowProvisions({
          strategy,
          provisionMigrations: (onBaselineSeam) =>
            provisionMigrations(migrationsInput, migrationsOpts, onBaselineSeam),
          provisionDeclarative: provisionDeclarative(
            declarativeInput,
            declarativeOpts,
            buffered === undefined ? output : buffered.output,
          ),
        });
        const [migrations, declarative] = yield* buffered === undefined
          ? provisions
          : provisions.pipe(Effect.ensuring(buffered.flush));
        return {
          migrationsUrl: migrations.migrationsUrl,
          declarativeUrl: declarative.declarativeUrl,
          allowSameDatabaseIdentity: allowSameDatabaseIdentityForPlanShadows({
            declarativeRestoredFromPgDataSnapshot: declarative.restoredFromPgDataSnapshot,
            sameSnapshotKey:
              migrations.snapshotKey !== undefined &&
              migrations.snapshotKey === declarative.snapshotKey,
          }),
        } satisfies PgDeltaNextPlanShadows;
      }, Effect.mapError(nextShadowError)),
    });
  }),
);
