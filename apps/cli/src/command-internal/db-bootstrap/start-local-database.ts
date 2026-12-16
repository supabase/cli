/**
 * Plain local-database start shared by `supabase db start` and the declarative `--local` paths.
 * Self-contained: resolves its own services, reports progress via `output.raw` only, and never
 * flushes telemetry.
 *
 * "Already running" is a success here, and callers print it differently (`db start` prints a
 * message, the declarative seam stays silent), so this returns a
 * {@link StartLocalDatabaseResult} discriminator instead of printing the terminal line itself.
 */

import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { Output } from "../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { NetworkIdFlag, resolveDebugWithProjectEnv } from "../global-flags.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { checkDbConfig } from "../db-config.read.ts";
import { DbConfigLoadError } from "../db-config.errors.ts";
import {
  resolveAuthExternalProviders,
  resolveGotruePasskeyWebauthn,
  resolveLocalConfigValues,
} from "../local-config-values.ts";
import { parseDuration, resolveHealthTimeoutSeconds } from "../duration.ts";
import { ramInBytes } from "../size-units.ts";
import { parseUrl } from "../storage-url.ts";
import { loadLocalProjectContext } from "../local-project-context.ts";
import { containerLoopbackRejection } from "../stack-listen-address.ts";
import { cliProjectFilterValue, localDbContainerId } from "../docker-ids.ts";
import { isBitbucketPipeline } from "../bitbucket-pipeline.ts";
import { dockerSupportsHealthStartInterval } from "../container-cli.ts";
import { holdProjectLifecycleLock } from "../project-lifecycle-lock.ts";
import { dbNotRunningError } from "../status-errors.ts";
import { buildLocalDbContainerInputs } from "./local-container-inputs.ts";
import { removeContainer } from "./container-lifecycle.ts";
import { awaitDockerHealthSettled } from "./health-check.ts";
import { localDbState } from "./local-db-running.ts";
import { leavesMigrationsApplied } from "../migration-checks.ts";
import { rollbackDatabaseStart } from "./rollback.ts";
import { backupVolumeExistsError, startDatabase } from "./start-database.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const dbConfigOverrideError = (dottedFieldPath: string) => (cause: unknown) =>
  new DbConfigLoadError({
    message: `invalid config for ${dottedFieldPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

/**
 * Maps a synchronous parser's malformed-value failure into a typed `DbConfigLoadError` — config
 * loading hard-fails on a bad decode before any Docker work runs.
 */
const wrapDbConfigParse = <T>(dottedFieldPath: string, thunk: () => T) =>
  Effect.try({ try: thunk, catch: dbConfigOverrideError(dottedFieldPath) });

type StartLocalDatabaseStatus = "already-running" | "started";

interface StartLocalDatabaseResult {
  readonly status: StartLocalDatabaseStatus;
}

/** Takes the project lifecycle lock into its scope; {@link startLocalDatabase} closes that scope after rollback. */
const startLocalDatabaseInScope = Effect.fn("DbBootstrap.startLocalDatabase")(function* (
  fromBackupFlag?: string,
) {
  const output = yield* Output;
  const cliSettings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const networkIdFlag = yield* NetworkIdFlag;

  // Config is loaded first thing: a missing config is tolerated (defaults), but a present config
  // that is malformed, references an undecryptable `encrypted:` secret, or fails validation
  // aborts before any container work. `checkDbConfig` does that load+validate, not
  // `isLocalDbRunning`'s best-effort read, which swallows config errors.
  const dbTomlValues = yield* checkDbConfig(fs, path, cliSettings.workdir);

  // Threaded into `rollbackDatabaseStart`'s own teardown (gates its `Pruned …:` stderr reports) and into
  // `buildLocalDbContainerInputs`'s own `setup.debug`, so a failed fresh-volume migrate job tees
  // its own stderr. Resolved with the `SUPABASE_DEBUG` shell/project-`.env` fallback, not the
  // bare flag.
  const debug = yield* resolveDebugWithProjectEnv(dbTomlValues.projectEnv);

  // The rest of config loading — full decode/resolution plus the eager duration-field
  // validation right below — also runs before the already-running check, so a malformed
  // `auth.*` duration field must fail this call even when Postgres is already running.
  const context = yield* loadLocalProjectContext(
    cliSettings.workdir,
    (message) => new DbConfigLoadError({ message }),
  );
  // This same `context` is passed into `buildLocalDbContainerInputs` below as
  // `preloadedContext`; that function returns the same context back verbatim.
  // `hostnameForValidation` here still feeds the discarded `resolveLocalConfigValues` call below.
  const { config, resolvedConfig, hostname: hostnameForValidation } = context;
  // Docker publishes every port on every interface, so a loopback-only request cannot be met.
  const loopback = containerLoopbackRejection(config.local?.listen_address);
  if (loopback !== undefined) return yield* new DbConfigLoadError(loopback);
  const document = resolvedConfig.loaded.document ?? {};

  // Every duration config field is decoded in this same unconditional pass, before Docker is
  // touched or the already-running check runs. The parsed values are discarded; only the
  // fail-fast behavior matters.
  yield* wrapDbConfigParse("auth.email.max_frequency", () =>
    parseDuration(config.auth.email.max_frequency),
  );
  yield* wrapDbConfigParse("auth.sms.max_frequency", () =>
    parseDuration(config.auth.sms.max_frequency),
  );
  if (
    config.auth.enabled &&
    !config.auth.sms.twilio.enabled &&
    !config.auth.sms.twilio_verify.enabled &&
    !config.auth.sms.messagebird.enabled &&
    !config.auth.sms.textlocal.enabled &&
    !config.auth.sms.vonage.enabled &&
    config.auth.sms.enable_signup
  ) {
    yield* output.raw("WARN: no SMS provider is enabled. Disabling phone login\n", "stderr");
  }
  const { timebox, inactivity_timeout: inactivityTimeout } = config.auth.sessions ?? {};
  if (timebox !== undefined) {
    yield* wrapDbConfigParse("auth.sessions.timebox", () => parseDuration(timebox));
  }
  if (inactivityTimeout !== undefined) {
    yield* wrapDbConfigParse("auth.sessions.inactivity_timeout", () =>
      parseDuration(inactivityTimeout),
    );
  }
  yield* wrapDbConfigParse("auth.mfa.phone.max_frequency", () =>
    parseDuration(config.auth.mfa.phone.max_frequency),
  );
  yield* wrapDbConfigParse("auth.passkey", () => resolveGotruePasskeyWebauthn(document));
  yield* wrapDbConfigParse("auth.external", () =>
    resolveAuthExternalProviders(asRecord(document["auth"]), config.auth.external),
  );
  yield* wrapDbConfigParse("storage.file_size_limit", () =>
    ramInBytes(config.storage.file_size_limit),
  );
  yield* wrapDbConfigParse("db.health_timeout", () =>
    resolveHealthTimeoutSeconds(config.db.health_timeout),
  );

  if (config.studio.enabled && config.studio.port === 0) {
    return yield* new DbConfigLoadError({
      message: "Missing required field in config: studio.port",
    });
  }
  if (config.studio.enabled) {
    yield* Effect.try({
      try: () => parseUrl(config.studio.api_url),
      catch: (cause) =>
        new DbConfigLoadError({
          message: `Invalid config for studio.api_url: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
  }
  if (config.local_smtp.enabled && config.local_smtp.port === 0) {
    return yield* new DbConfigLoadError({
      message: "Missing required field in config: local_smtp.port",
    });
  }

  // `resolveLocalConfigValues` is the same resolver `buildLocalDbContainerInputs` calls again
  // below to build the real `values`. Calling it eagerly here too forces its internal
  // decode-time failures (auth.captcha, jwt_secret length, signing_keys_path, api.tls cert/key
  // reads, auth.external required fields, email/notification template reads) to surface before
  // the already-running shortcut. The result is discarded; `buildLocalDbContainerInputs` below
  // re-resolves the real values.
  yield* resolveLocalConfigValues(
    config,
    hostnameForValidation,
    cliSettings.workdir,
    document,
    resolvedConfig.hasConfigFile ? resolvedConfig.loaded.path : undefined,
  ).pipe(Effect.mapError((cause) => new DbConfigLoadError({ message: cause.message })));

  // Held until this call returns, after any rollback has run.
  yield* holdProjectLifecycleLock(context.projectId);

  // If the db container is already up, tell the caller and stop here. Runs after the config
  // load/validation above.
  // Probed by the same project id bring-up uses, so a stopped container is removed by the name
  // that was inspected.
  const dbState = yield* localDbState(spawner, fs, path, cliSettings.workdir, context.projectId);
  const running = dbState.exists && dbState.running;
  const recoverStopped = dbState.exists && !dbState.running;
  yield* Effect.annotateCurrentSpan({
    "db.already_running": running,
    "db.recover_stopped": recoverStopped,
  });
  if (running) {
    return { status: "already-running" } satisfies StartLocalDatabaseResult;
  }
  // Bitbucket has no named volumes, so removing the container would destroy its data.
  if (dbState.exists) {
    const inBitbucketPipeline = yield* isBitbucketPipeline(context.projectEnvValues).pipe(
      Effect.mapError((error) => new DbConfigLoadError({ message: error.message })),
    );
    if (inBitbucketPipeline) {
      return yield* dbNotRunningError(localDbContainerId(context.projectId), dbState.status);
    }
  }

  // Resolve a relative `--from-backup` against the caller's cwd, captured before any workdir
  // change. An empty `--from-backup ""` is a normal no-backup start, so treat it as absent
  // rather than joining it to a directory path.
  const fromBackup =
    fromBackupFlag === undefined || fromBackupFlag === ""
      ? undefined
      : path.isAbsolute(fromBackupFlag)
        ? fromBackupFlag
        : path.join(runtimeInfo.cwd, fromBackupFlag);

  // A stopped container's named volume always exists, so a restore is refused before the
  // container is removed.
  if (recoverStopped && fromBackup !== undefined) {
    return yield* backupVolumeExistsError();
  }

  // Not running → bring up the container natively. `context` (loaded eagerly above) is threaded
  // through as `preloadedContext` so this call reuses it instead of calling
  // `loadLocalProjectContext` a second time.
  const inputs = yield* buildLocalDbContainerInputs(
    spawner,
    cliSettings.workdir,
    networkIdFlag,
    runtimeInfo.platform,
    debug,
    undefined,
    context,
    dbState.exists ? dbState.network : undefined,
  );
  const {
    context: { projectId, hostname },
    values,
    bootstrapConfig,
    networkId,
    containerOpts,
    dbContainerId,
    postgresSpecBase,
    resolvePostgresImage,
    setup,
  } = inputs;

  const filterValue = cliProjectFilterValue(projectId);

  // Only the db container: `db start` leaves the project's other services alone.
  if (recoverStopped) {
    yield* removeContainer(spawner, dbContainerId).pipe(
      Effect.withSpan("DbBootstrap.recoverStoppedDatabase"),
    );
  }

  // Assigned by `startDatabase`'s own pre-create volume-existence check; defaults to
  // `false` so a rollback triggered by an earlier failure (e.g. network creation) never
  // deletes a volume this run never confirmed was fresh.
  let isFreshVolume = false;

  // Runs the exact start-database sequence (network -> volume probe -> container create+start
  // -> health wait -> fresh-volume setup -> `_current_branch`) — shared with `supabase start`,
  // see `startDatabase`'s own header. Any failure rolls back only what `db start` creates.
  yield* startDatabase(spawner, {
    fs,
    path,
    workdir: cliSettings.workdir,
    projectId,
    networkId,
    hostname,
    dbContainerId,
    dbPort: values.dbPort,
    containerOpts: {
      ...containerOpts,
      healthStartInterval: yield* dockerSupportsHealthStartInterval(spawner),
    },
    // `db reset` has no `fromBackup` concept at all, so `postgresSpecBase` omits it.
    postgresSpec: { ...postgresSpecBase, fromBackup },
    // Only the `db` container's own image, resolved lazily, right where it would be
    // resolved internally otherwise — no other service's image is pre-pulled here.
    resolvePostgresImage,
    postgresMajorVersion: bootstrapConfig.postgresMajorVersion,
    dbHealthTimeoutSeconds: bootstrapConfig.dbHealthTimeoutSeconds,
    setup,
    webhooksEnabled: dbTomlValues.webhooksEnabled,
    onFreshVolumeResolved: (resolved) => {
      isFreshVolume = resolved;
    },
  }).pipe(
    // A failed end-state security check leaves the started database running with its migrations.
    Effect.onError((cause) =>
      leavesMigrationsApplied(cause)
        ? Effect.void
        : rollbackDatabaseStart(spawner, filterValue, dbContainerId, isFreshVolume, debug),
    ),
  );

  // The connect probe returns before Docker's first health probe, and `status` and the
  // already-running gate still read Docker health.
  yield* awaitDockerHealthSettled(spawner, dbContainerId);

  return { status: "started" } satisfies StartLocalDatabaseResult;
});

/**
 * Starts the local Postgres database, or no-ops when it is already running. See this module's
 * own header for the full design rationale.
 *
 * `fromBackupFlag` is `db start`'s own `--from-backup` value, resolved against the caller's cwd
 * before being passed in; the declarative seam's `ensureLocalDatabaseStarted` always calls with
 * no argument.
 */
export const startLocalDatabase = (fromBackupFlag?: string) =>
  Effect.scoped(startLocalDatabaseInScope(fromBackupFlag));
