import { Effect, FileSystem, Option, Path, Redacted, Result, Schema } from "effect";
import { type DatabaseInstance, type Stack } from "@supabase/stack/effect";
import type { ArtifactPin, ArtifactSelection } from "@supabase/stack/internal/artifacts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { Output } from "../shared/output/output.service.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { StackApi } from "./stack-api.ts";
import { initializeStackDatabase } from "./stack-bootstrap.ts";
import { catalogSuggestion } from "./stack-catalog-setup.ts";
import { stackProjectRuntime } from "./stack-local-database.ts";
import { stackPreloadOptions, stackPreloadConflict } from "./stack-config.ts";
import { selectStackRuntime, type StackRuntime } from "./stack-runtime.ts";
import { sharedMemorySuggestion, StackEnvSelection } from "./stack-target.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { toPostgresURL } from "./postgres-url.ts";
import {
  connectShadowDatabase,
  ShadowDbError,
  type ShadowSetupInput,
} from "./db-bootstrap/shadow-database.ts";
import { resolveSetupWebhooksEnabled, type SetupDatabaseOptions } from "./db-bootstrap/db-setup.ts";
import { listLocalMigrationPaths } from "./migration-history.ts";
import { applyMigrations } from "./migration-apply.ts";
import { stackShadowCacheEntry, stackShadowCacheRoles } from "./stack-shadow-cache.ts";
import { selectionForRequest } from "./stack-project-selection.ts";

export interface StackShadowAcquiredHandle {
  readonly stack: Stack;
  readonly database: DatabaseInstance;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly runtime: StackRuntime;
  readonly databasePin: ArtifactPin;
  /** Cache lineage when a baseline was restored or atomically published by this handle. */
  readonly snapshotKey?: string;
  readonly restoredFromSnapshot: boolean;
}

interface ShadowOptions {
  readonly port?: number;
  readonly runtime?: StackRuntime;
  readonly webhooks?: SetupDatabaseOptions["webhooks"];
  readonly bypassCache?: boolean;
}

const shadowError = (cause: { readonly message: string }) => {
  if (cause instanceof ShadowDbError) return cause;
  const suggestion = catalogSuggestion(cause) ?? sharedMemorySuggestion(cause.message);
  return new ShadowDbError({
    message: cause.message,
    reason: "database",
    ...(suggestion === undefined ? {} : { suggestion }),
  });
};

const causeMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Selects the shadow runtime: the project stack's saved runtime, otherwise automatic selection. The
 * shadow also serves remote targets, which `SUPABASE_STACK` never changes, so only `--stack` counts.
 */
export const stackShadowRuntime = Effect.gen(function* () {
  const projectRuntime = yield* stackProjectRuntime.pipe(
    Effect.provideService(StackEnvSelection, false),
  );
  return yield* selectStackRuntime(projectRuntime).pipe(
    Effect.mapError(
      (error) =>
        new ShadowDbError({
          message: `${error.message} ${error.suggestion}`,
          reason: "docker_daemon",
        }),
    ),
  );
});

const acquireNamespace = Effect.fn("StackShadow.acquireNamespace")(function* (opts: ShadowOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const api = yield* StackApi;
  const settings = yield* CommandSettings;
  const runtime = opts.runtime ?? (yield* stackShadowRuntime);
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-shadow-" });
  const stack = yield* api.create({
    projectRoot: root,
    stateRoot: path.join(settings.supabaseHome, "stacks"),
    cacheRoot: path.join(settings.supabaseHome, "cache", "stack"),
    runtime,
    lifetime: "session",
  });
  return { stack, runtime };
});

const initialize = Effect.fn("StackShadow.initialize")(function* (
  stack: Stack,
  runtime: StackRuntime,
  selection: ArtifactSelection,
  input: ShadowSetupInput<unknown>,
  opts: ShadowOptions,
) {
  const runtimeInfo = yield* RuntimeInfo;
  const dbSettings = yield* Schema.decodeEffect(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  )(
    Object.fromEntries(
      Object.entries(input.db.settings ?? {}).filter(([, value]) => value !== undefined),
    ),
  ).pipe(Effect.mapError(shadowError));
  const preloadOptions = stackPreloadOptions(input.context?.config);
  // Checked before any database exists, so a conflicting shadow is never started or cached.
  const preloadConflict = stackPreloadConflict(
    preloadOptions.excludedPreloadLibraries,
    resolveSetupWebhooksEnabled(opts.webhooks, input.setup.webhooksEnabled),
  );
  if (preloadConflict !== undefined)
    return yield* new ShadowDbError({
      message: preloadConflict,
      reason: "container_configuration",
    });
  const createDatabase = () =>
    stack.services.create({
      service: "database",
      pin: selection.database,
      config: {
        databasePassword: Redacted.make(input.password),
        jwtSecret: Redacted.make(input.jwtSecret),
        jwtExpiry: input.jwtExpiry,
        healthTimeoutMs: input.healthTimeoutSeconds * 1_000,
        // The disposable shadow can skip durability work; an explicit stop still checkpoints.
        stopGraceSeconds: 0,
        ...(input.rootKey === undefined ? {} : { rootKey: Redacted.make(input.rootKey) }),
        settings: dbSettings,
        ...preloadOptions,
      },
      endpoints: { sql: { port: opts.port ?? "auto" } },
    });
  let database = yield* createDatabase();
  const cacheResolution = yield* Effect.result(
    stackShadowCacheEntry(
      input,
      selection,
      runtime,
      runtimeInfo.platform,
      runtimeInfo.arch,
      opts.webhooks,
      opts.bypassCache,
    ),
  );
  const output = yield* Output;
  const cache = Result.isSuccess(cacheResolution) ? cacheResolution.success : undefined;
  const startReady = (db: DatabaseInstance) =>
    Effect.gen(function* () {
      yield* db.start;
      yield* db.ready;
    });
  if (Result.isFailure(cacheResolution))
    yield* output.raw(
      `Warning: stack shadow cache unavailable: ${causeMessage(cacheResolution.failure)}; continuing uncached.\n`,
      "stderr",
    );
  let restored = false;
  if (cache !== undefined) {
    const warmAttempt = yield* Effect.result(
      Effect.gen(function* () {
        const restoredSnapshot = yield* database.restoreSnapshot(cache.key);
        if (!restoredSnapshot) return false;
        yield* startReady(database);
        return true;
      }),
    );
    if (Result.isSuccess(warmAttempt)) {
      restored = warmAttempt.success;
      if (!restored) yield* startReady(database);
    } else {
      yield* output.raw(
        `Warning: cached stack shadow baseline unusable (${causeMessage(warmAttempt.failure)}); recreating.\n`,
        "stderr",
      );
      yield* database.destroy;
      database = yield* createDatabase();
      yield* startReady(database);
    }
  } else {
    yield* startReady(database);
  }
  if (!restored)
    yield* initializeStackDatabase({
      target: {
        stack,
        database,
        selection,
        databaseServices: [
          ...(input.setup.authEnabledForSetup ? ["auth" as const] : []),
          ...(input.setup.storageEnabledForSetup ? ["storage" as const] : []),
          ...(input.setup.realtimeEnabledForSetup ? ["realtime" as const] : []),
        ],
      },
      overlay: {
        ...(opts.webhooks === undefined ? {} : { webhooks: opts.webhooks }),
        webhooksEnabled: input.setup.webhooksEnabled,
        apiAutoExposeNewTables: input.setup.apiAutoExposeNewTables,
        vault: input.setup.vault,
        workdir: input.workdir,
        announceRoles: false,
      },
    });
  let snapshotKey = restored ? cache?.key : undefined;
  if (!restored && cache !== undefined) {
    const rolesAfter = yield* Effect.result(stackShadowCacheRoles(input));
    if (Result.isFailure(rolesAfter)) {
      yield* output.raw(
        `Warning: stack shadow baseline not cached: unable to read supabase/roles.sql (${causeMessage(rolesAfter.failure)}).\n`,
        "stderr",
      );
    } else if (rolesAfter.success === cache.rolesSql) {
      const published = yield* Effect.result(
        database.stop.pipe(Effect.flatMap(() => database.saveSnapshot(cache.key))),
      );
      yield* startReady(database);
      if (Result.isSuccess(published)) {
        snapshotKey = cache.key;
      } else {
        yield* output.raw(
          `Warning: stack shadow baseline not cached: ${causeMessage(published.failure)}.\n`,
          "stderr",
        );
      }
    }
  }
  const credentials = yield* database.credentials({ from: "host" });
  const credentialUrl = credentials.databaseUrl;
  const credentialsConn =
    credentialUrl === undefined ? undefined : yield* parseConnectionString(credentialUrl);
  if (credentialsConn === undefined || credentialUrl === undefined)
    return yield* new ShadowDbError({
      message: "Shadow database URL is unavailable",
      reason: "connect",
    });
  const url = toPostgresURL({ ...credentialsConn, user: "postgres" });
  const conn = credentialsConn;
  return {
    stack,
    database,
    url,
    host: conn.host,
    port: conn.port,
    runtime,
    databasePin: selection.database,
    snapshotKey,
    restoredFromSnapshot: restored,
  } satisfies StackShadowAcquiredHandle;
});

/**
 * Acquires a fresh shadow for callers whose enclosing scope owns its lifetime. The shadow is a
 * session stack, so its owner destroys it even when this process exits abruptly.
 */
export const stackAcquireShadowDatabase = Effect.fn("StackShadow.acquire")(function* (
  input: ShadowSetupInput<unknown>,
  opts: ShadowOptions = {},
) {
  const output = yield* Output;
  const selection = yield* selectionForRequest({
    projectRoot: input.workdir,
    majorVersion: input.setup.majorVersion,
    orioledbVersion: input.db.orioledb_version,
    services: input.context?.config.local?.services,
    appliedRemote:
      input.context === undefined
        ? undefined
        : Option.getOrUndefined(input.context.resolvedConfig.appliedRemote),
  }).pipe(
    Effect.mapError(
      (error) =>
        new ShadowDbError({
          message: error.message,
          reason: "container_configuration",
          cause: error,
        }),
    ),
  );
  const namespace = yield* Effect.acquireRelease(acquireNamespace(opts), ({ stack }) =>
    stack.destroy.pipe(
      Effect.catch((cause) =>
        output.raw(`Failed to destroy shadow stack ${stack.id}: ${cause.message}.\n`, "stderr"),
      ),
    ),
  );
  return yield* initialize(namespace.stack, namespace.runtime, selection, input, opts);
}, Effect.mapError(shadowError));

/** Runs a command against a fresh shadow, then destroys its owned namespace. */
export const stackWithShadowDatabase = Effect.fn("StackShadow.withDatabase")(
  <A, E, R>(
    input: ShadowSetupInput<unknown>,
    use: (handle: StackShadowAcquiredHandle) => Effect.Effect<A, E, R>,
    opts: ShadowOptions = {},
  ) => Effect.scoped(stackAcquireShadowDatabase(input, opts).pipe(Effect.flatMap(use))),
);

export const stackMigrateShadow = Effect.fn("StackShadow.migrate")(function* (
  handle: StackShadowAcquiredHandle,
  input: ShadowSetupInput<unknown>,
) {
  const migrationsDir = input.path.join(input.workdir, "supabase", "migrations");
  const pending = yield* listLocalMigrationPaths(input.fs, input.path, migrationsDir).pipe(
    Effect.mapError((cause) => new ShadowDbError({ message: cause.message, reason: "filesystem" })),
  );
  const conn = yield* parseConnectionString(handle.url);
  if (conn === undefined)
    return yield* new ShadowDbError({ message: "Invalid shadow database URL", reason: "connect" });
  const session = yield* connectShadowDatabase(conn);
  yield* applyMigrations(
    session,
    input.fs,
    input.path,
    pending,
    (message) => new ShadowDbError({ message, reason: "database" }),
  ).pipe(
    Effect.catchTag("DbConnectError", (cause) =>
      Effect.fail(new ShadowDbError({ message: cause.message, reason: "connect" })),
    ),
    Effect.mapError(shadowError),
  );
});

export const stackPrepareShadowSource = Effect.fn("StackShadow.prepareSource")(
  (handle: StackShadowAcquiredHandle, input: ShadowSetupInput<unknown>) =>
    Effect.scoped(stackMigrateShadow(handle, input)).pipe(
      Effect.as({ sourceUrl: handle.url, targetUrlOverride: undefined }),
    ),
);
