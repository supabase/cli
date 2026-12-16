import { Clock, Context, Effect, FileSystem, Option, Path, Redacted, Result, Schema } from "effect";
import { type DatabaseInstance, type Stack } from "@supabase/stack/effect";
import type { ArtifactPin, ArtifactSelection } from "@supabase/stack/internal/artifacts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { Output } from "../shared/output/output.service.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { StackApi } from "./stack-api.ts";
import { initializeStackDatabase } from "./stack-bootstrap.ts";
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
import {
  stackDerivedShadowEligible,
  stackDerivedShadowKey,
  stackShadowCacheEntry,
  stackShadowCacheRoles,
  stackShadowMigrationDigests,
  stackShadowMigrations,
  type StackShadowMigration,
} from "./stack-shadow-cache.ts";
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
  /** Local migrations in replay order; set only when a cached acquire opted into `migrations`. */
  readonly migrations?: ReadonlyArray<StackShadowMigration>;
  /** How many of `migrations` the restored derived snapshot already holds. */
  readonly migratedPrefix: number;
  /** Key of the restored derived snapshot, which a publish from this handle replaces. */
  readonly derivedKey?: string;
}

interface ShadowOptions {
  readonly port?: number;
  readonly runtime?: StackRuntime;
  readonly webhooks?: SetupDatabaseOptions["webhooks"];
  readonly bypassCache?: boolean;
  /** Restores and publishes derived snapshots holding a prefix of the local migrations. */
  readonly migrations?: boolean;
}

/* Derived lookups try the full list and the two shorter prefixes. */
const derivedPrefixes = 3;

/** Migration execution time from which a replay on the baseline publishes a derived shadow. */
export const StackDerivedPublishMillis = Context.Reference<number>(
  "supabase/stack-shadow/DerivedPublishMillis",
  { defaultValue: () => 3_000 },
);

const shadowError = (cause: { readonly message: string }) => {
  if (cause instanceof ShadowDbError) return cause;
  const suggestion = sharedMemorySuggestion(cause.message);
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
  let migrations: ReadonlyArray<StackShadowMigration> | undefined;
  if (cache !== undefined && opts.migrations === true && (yield* stackDerivedShadowEligible)) {
    const listed = yield* Effect.result(stackShadowMigrations(input));
    if (Result.isSuccess(listed)) migrations = listed.success;
    else
      yield* output.raw(
        `Warning: migrated stack shadow not cached: ${causeMessage(listed.failure)}.\n`,
        "stderr",
      );
  }
  /* Restores the longest recent prefix that has a derived snapshot, if any. */
  const restoreDerived = Effect.fnUntraced(function* (
    db: DatabaseInstance,
    baselineKey: string,
    list: ReadonlyArray<StackShadowMigration>,
  ) {
    const shortest = Math.max(1, list.length - derivedPrefixes + 1);
    for (let length = list.length; length >= shortest; length--) {
      const key = yield* stackDerivedShadowKey(input, baselineKey, list.slice(0, length));
      if (yield* db.restoreSnapshot(key, { scope: "derived" })) return { length, key };
    }
    return undefined;
  });
  let migratedPrefix = 0;
  let derivedKey: string | undefined;
  if (cache !== undefined && migrations !== undefined) {
    const derived = yield* Effect.result(
      Effect.gen(function* () {
        const hit = yield* restoreDerived(database, cache.key, migrations);
        if (hit !== undefined) yield* startReady(database);
        return hit;
      }),
    );
    if (Result.isSuccess(derived)) {
      migratedPrefix = derived.success?.length ?? 0;
      derivedKey = derived.success?.key;
    } else {
      yield* output.raw(
        `Warning: migrated stack shadow unusable (${causeMessage(derived.failure)}); restoring the baseline.\n`,
        "stderr",
      );
      yield* database.destroy;
      database = yield* createDatabase();
    }
  }
  let restored = migratedPrefix > 0;
  if (cache !== undefined && !restored) {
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
  } else if (cache === undefined) {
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
    ...(migrations === undefined ? {} : { migrations }),
    migratedPrefix,
    ...(derivedKey === undefined ? {} : { derivedKey }),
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

/* A fresh login reproduces this session only when its login role and the defaults that login
applies are unchanged, and it holds no open transaction, role, temp object or type, prepared
statement or cursor. Sent without parameters, so the simple protocol keeps the transaction and
statement start equal outside a transaction block, and qualified past the replay's search_path. */
const sessionState = `SELECT session_user::text AS who,
  (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(setdatabase, setrole, setconfig) ORDER BY setdatabase, setrole), '[]')::text
    FROM pg_catalog.pg_db_role_setting WHERE setrole IN (0, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user))
    AND setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()))) AS settings,
  current_user = session_user AND pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp()
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.pg_my_temp_schema())
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace = pg_catalog.pg_my_temp_schema())
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_type WHERE typnamespace = pg_catalog.pg_my_temp_schema())
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_prepared_statements WHERE name <> '')
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_cursors WHERE name <> '') AS clean`;

/* Returns the migration execution time, excluding the connection, and whether the session
ended in a state a fresh login reproduces (checked only when `check` is set). */
const replayMigrations = Effect.fn("StackShadow.replay")(function* (
  handle: StackShadowAcquiredHandle,
  input: ShadowSetupInput<unknown>,
  pending: ReadonlyArray<string>,
  check = false,
) {
  const conn = yield* parseConnectionString(handle.url);
  if (conn === undefined)
    return yield* new ShadowDbError({ message: "Invalid shadow database URL", reason: "connect" });
  const session = yield* connectShadowDatabase(conn);
  const before = check ? yield* Effect.result(session.query(sessionState)) : undefined;
  const started = yield* Clock.currentTimeMillis;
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
  const elapsed = (yield* Clock.currentTimeMillis) - started;
  if (before === undefined || Result.isFailure(before)) return { elapsed, clean: false };
  const after = yield* Effect.result(session.query(sessionState));
  const [start, end] = [before.success[0], Result.isSuccess(after) ? after.success[0] : undefined];
  return {
    elapsed,
    clean:
      end?.clean === true &&
      end.who === start?.who &&
      typeof end.settings === "string" &&
      end.settings === start?.settings,
  };
}, Effect.scoped);

const sameFile = (left: StackShadowMigration, right: StackShadowMigration | undefined) =>
  right !== undefined &&
  left.path === right.path &&
  left.digest === right.digest &&
  left.size === right.size &&
  left.mtime === right.mtime;

export const stackMigrateShadow = Effect.fn("StackShadow.migrate")(function* (
  handle: StackShadowAcquiredHandle,
  input: ShadowSetupInput<unknown>,
) {
  const { migrations, migratedPrefix, snapshotKey, database, derivedKey } = handle;
  if (migrations === undefined) {
    const pending = yield* listLocalMigrationPaths(
      input.fs,
      input.path,
      input.path.join(input.workdir, "supabase", "migrations"),
    ).pipe(
      Effect.mapError(
        (cause) => new ShadowDbError({ message: cause.message, reason: "filesystem" }),
      ),
    );
    yield* replayMigrations(handle, input, pending);
    return;
  }
  const output = yield* Output;
  /* Re-listed so a change since acquire is replayed or refused; acquire already warned. */
  const current = yield* stackShadowMigrations(input).pipe(
    Effect.provideService(Output, { ...output, raw: () => Effect.void }),
    Effect.mapError(
      (cause) => new ShadowDbError({ message: causeMessage(cause), reason: "filesystem" }),
    ),
  );
  const restoredPrefix = migrations.slice(0, migratedPrefix);
  if (
    restoredPrefix.some(
      (migration, index) =>
        migration.path !== current[index]?.path || migration.digest !== current[index]?.digest,
    )
  )
    return yield* new ShadowDbError({
      message:
        "Local migrations changed while the shadow database was being prepared. Rerun the command.",
      reason: "filesystem",
    });
  const pending = current.slice(migratedPrefix);
  if (pending.length === 0) return;
  const replay = yield* replayMigrations(
    handle,
    input,
    pending.map((migration) => migration.path),
    true,
  );
  if (snapshotKey === undefined || !replay.clean) return;
  if (migratedPrefix === 0 && replay.elapsed < (yield* StackDerivedPublishMillis)) return;
  /* An edit since hashing, even one reverted since, may have been replayed: never publish it. */
  const after = yield* Effect.result(
    stackShadowMigrationDigests(
      input,
      current.map((migration) => migration.path),
    ),
  );
  if (
    Result.isFailure(after) ||
    after.success.some((migration, index) => !sameFile(migration, current[index]))
  )
    return;
  const published = yield* Effect.result(
    Effect.gen(function* () {
      const key = yield* stackDerivedShadowKey(input, snapshotKey, current);
      yield* database.stop;
      yield* database.saveSnapshot(key, {
        scope: "derived",
        ...(derivedKey === undefined ? {} : { replaces: derivedKey }),
      });
    }),
  );
  yield* database.start.pipe(Effect.andThen(database.ready), Effect.mapError(shadowError));
  if (Result.isFailure(published))
    yield* output.raw(
      `Warning: migrated stack shadow not cached: ${causeMessage(published.failure)}.\n`,
      "stderr",
    );
});

export const stackPrepareShadowSource = Effect.fn("StackShadow.prepareSource")(
  (handle: StackShadowAcquiredHandle, input: ShadowSetupInput<unknown>) =>
    stackMigrateShadow(handle, input).pipe(
      Effect.as({ sourceUrl: handle.url, targetUrlOverride: undefined }),
    ),
);
