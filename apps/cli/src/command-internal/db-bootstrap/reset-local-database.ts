/**
 * Resets the local database in-process — shared by `db reset`'s handler and the `db schema
 * declarative`/`sync` local-reset paths, so neither needs to shell out to a separate process.
 * `db reset`'s own handler is the only caller that ever passes a non-empty `version`; the
 * declarative callers always want the plain full reset. Seeding follows the resolved config:
 * `--no-seed`, `--sql-paths` and `SUPABASE_DB_SEED_ENABLED` all arrive through it.
 *
 * Always prints its own two stderr lines via `output.raw`, regardless of `output.format`, but
 * never the JSON `output.success(...)` envelope — that belongs to a top-level `db reset`
 * invocation only, emitted by its own handler after calling this function.
 */

import type { StackError } from "@supabase/stack/effect";
import { Data, Effect, FileSystem, Option, Path, Ref } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { branchClause, detectGitBranch } from "../../shared/git/git-branch.ts";
import {
  DebugFlag,
  NetworkIdFlag,
  resolveExperimentalWithProjectEnv,
  resolveYesWithProjectEnv,
} from "../global-flags.ts";
import { Output } from "../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import {
  actionability,
  causeDeclaration,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../shared/telemetry/error-actionability.ts";
import { aqua, yellow } from "../colors.ts";
import { isContainerNotFoundMessage } from "../container-cli.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { checkDbConfig, loadProjectEnvValues, readDbConfig } from "../db-config.read.ts";
import { serviceContainerName } from "../docker-ids.ts";
import { inspectContainerState } from "../docker-lifecycle.ts";
import { configureLoopbackProxyBypass } from "../hostname.ts";
import { loadLocalProjectContext } from "../local-project-context.ts";
import {
  MigrationChecksBlockedError,
  MigrationChecksDeferral,
  MigrationChecksSkipped,
  migrationChecksRun,
  preflightMigrationChecks,
} from "../migration-checks.ts";
import { hasConfiguredBuckets, seedBucketsRun } from "../seed-buckets.ts";
import { resolveStorageCredentials, withStorageGatewayFetch } from "../storage-credentials.ts";
import { awaitStorageReady } from "./await-storage-ready.ts";
import { waitForHealthyServices } from "./health-check.ts";
import { buildLocalDbContainerInputs } from "./local-container-inputs.ts";
import { localDbState } from "./local-db-running.ts";
import { recreateLocalDatabase } from "./recreate-local-database.ts";
import { KongReloadError, reloadKong, restartContainer } from "./restart-services.ts";
import { currentStackBackend } from "../stack-backend.ts";
import { stackOpenReadyProject } from "../stack-local-database.ts";
import {
  classifyStorageCapability,
  describeStorageCapability,
  enableStorageAdvice,
  StackStorageCapabilityError,
  StackStorageUnavailableError,
  stackStorageEndpointFor,
} from "../stack-storage.ts";
import { configFileRefOf } from "../config-advice.ts";
import { loadStackConfig } from "../stack-config.ts";
import { readSelectionOrBundled } from "../stack-lock.ts";
import { catalogDatabaseServices, StackCatalogSetup } from "../stack-catalog-setup.ts";
import {
  initializeStackDatabase,
  projectCatalogOverlay,
  StackBootstrapError,
} from "../stack-bootstrap.ts";
import { failedOutcomesDetail, selectedStackFlags } from "../stack-target.ts";

/** The local database container is not running. */
class ResetLocalDbNotRunningError extends Data.TaggedError("ResetLocalDbNotRunningError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.startStack;
  }
}

class ResetLocalDbFailedError extends Data.TaggedError("ResetLocalDbFailedError")<{
  readonly message: string;
  readonly suggestion?: string;
  readonly cause?: unknown;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return causeDeclaration(this.cause) ?? actionability.dbConnection;
  }
}

/** ` to version: X`, or `...` when resetting to the latest migration. */
const toLogMessage = (version: string): string =>
  version.length > 0 ? ` to version: ${version}` : "...";

export interface ResetLocalDatabaseInput {
  /** The resolved reset migration version (`""` for every pending migration, `db reset`'s default). */
  readonly version: string;
}

const PLAIN_FULL_RESET: ResetLocalDatabaseInput = { version: "" };

const notRunning = () =>
  new ResetLocalDbNotRunningError({
    message: `${aqua("supabase start")} is not running.`,
  });

const resetFailed = (message: string, cause?: unknown) =>
  new ResetLocalDbFailedError({ message, ...(cause === undefined ? {} : { cause }) });

const suggestionOf = (error: unknown): string | undefined =>
  error instanceof StackStorageUnavailableError ||
  error instanceof StackStorageCapabilityError ||
  error instanceof KongReloadError
    ? error.suggestion
    : undefined;

/**
 * Resets the local database in-process. See this module's own header for the full design
 * rationale. A failed end-state security check is reported once every service is back up.
 */
export const resetLocalDatabase = Effect.fn("DbBootstrap.resetLocalDatabase")(function* (
  input: ResetLocalDatabaseInput = PLAIN_FULL_RESET,
) {
  const deferredChecks = yield* Ref.make(Option.none<MigrationChecksBlockedError>());
  yield* resetLocalDatabaseAndServices(input).pipe(
    Effect.provideService(MigrationChecksDeferral, deferredChecks),
  );
  const checksFailure = yield* Ref.get(deferredChecks);
  if (Option.isSome(checksFailure)) return yield* checksFailure.value;
});

const resetLocalDatabaseAndServices = Effect.fnUntraced(function* (input: ResetLocalDatabaseInput) {
  const backend = yield* currentStackBackend;
  const output = yield* Output;
  const cliSettings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const workdir = cliSettings.workdir;
  // Load the project env first so a `SUPABASE_EXPERIMENTAL` set only in `supabase/.env` is
  // honored by the experimental gate below.
  const projectEnv = yield* loadProjectEnvValues(fs, path, workdir);
  const yes = yield* resolveYesWithProjectEnv(projectEnv);
  const experimental = yield* resolveExperimentalWithProjectEnv(projectEnv);

  // Abort on a bad config before wiping the local database.
  const checkedConfig = yield* checkDbConfig(fs, path, workdir);
  yield* preflightMigrationChecks(migrationChecksRun(checkedConfig, yield* MigrationChecksSkipped));
  yield* Effect.annotateCurrentSpan("stack.backend", backend.kind);

  if (backend.kind === "stack") {
    const opened = yield* stackOpenReadyProject;
    if (Option.isNone(opened))
      return yield* new ResetLocalDbNotRunningError({ message: "The local stack is not running." });
    const catalog = yield* Effect.serviceOption(StackCatalogSetup);
    if (Option.isNone(catalog)) return yield* resetFailed("stack catalog setup is unavailable");
    const config = yield* loadStackConfig(workdir, { selection: readSelectionOrBundled }).pipe(
      Effect.mapError((cause) => resetFailed(cause.message, cause)),
    );
    const toml = yield* readDbConfig(fs, path, workdir);
    const databaseStatus = yield* opened.value.database.status.pipe(
      Effect.mapError((cause) => resetFailed(`failed to inspect stack: ${cause.message}`)),
    );
    if (databaseStatus.config.service !== "database")
      return yield* resetFailed("the local stack primary service is not a database");
    const composition = yield* opened.value.stack.composition.describe.pipe(
      Effect.mapError((cause) =>
        resetFailed(`failed to inspect stack composition: ${cause.message}`),
      ),
    );
    const members = yield* Effect.forEach(composition.members, ({ id }) =>
      opened.value.stack.services
        .get(id)
        .pipe(
          Effect.mapError((cause) =>
            resetFailed(`failed to inspect stack service: ${cause.message}`),
          ),
        ),
    );
    // A database-only composition is the `db start` overlay, which provisions schemas from config;
    // a full stack keeps its saved members so `stack start --exclude` choices hold.
    const databaseServices = members.every((member) => member.service === "database")
      ? (["auth", "realtime", "storage"] as const).filter(
          (service) => config.source[service].enabled,
        )
      : catalogDatabaseServices(members);
    // The one-shots run the artifacts the saved services were created with.
    const savedPins = yield* Effect.forEach(members, (member) =>
      member.status.pipe(
        Effect.map(({ config: saved }) => [saved.service, saved.pin] as const),
        Effect.mapError((cause) =>
          resetFailed(`failed to inspect stack service: ${cause.message}`),
        ),
      ),
    );
    const stackFlags = yield* selectedStackFlags;
    const leftStopped = (reason: string, detail?: string) =>
      output.raw(
        `${yellow("WARNING:")} local stack services were left stopped: ${reason}${detail === undefined ? "" : `\n${detail}`}\nRun supabase stack restart${stackFlags}, then run supabase db reset${stackFlags} again to recover the stack.\n`,
        "stderr",
      );
    // A stack stopped from another terminal meanwhile has no owner, so it stays stopped silently.
    const unlessOwnerGone = <A, R>(recover: Effect.Effect<A, StackError, R>) =>
      recover.pipe(
        Effect.catch((cause) =>
          cause.reason === "owner-unavailable"
            ? Effect.void
            : leftStopped(cause.message, failedOutcomesDetail(cause)),
        ),
      );
    yield* output.raw(`Resetting local database${toLogMessage(input.version)}\n`, "stderr");
    yield* Effect.gen(function* () {
      yield* opened.value.stack.composition.stop.pipe(
        Effect.mapError((cause) =>
          resetFailed(`failed to stop local stack: ${cause.message}`, cause),
        ),
      );
      // The services are stopped from here on, so an unfinished reset says how to recover them.
      yield* Effect.gen(function* () {
        yield* opened.value.database.resetData.pipe(
          Effect.mapError((cause) =>
            resetFailed(`failed to reset local database: ${cause.message}`, cause),
          ),
        );
        yield* opened.value.database.start.pipe(
          Effect.mapError((cause) =>
            resetFailed(`failed to start local database: ${cause.message}`, cause),
          ),
        );
        yield* opened.value.database.ready.pipe(
          Effect.mapError((cause) =>
            resetFailed(`failed to ready local database: ${cause.message}`, cause),
          ),
        );
      }).pipe(
        Effect.onError(() =>
          unlessOwnerGone(
            opened.value.database.status.pipe(
              Effect.andThen(leftStopped("the database reset did not finish")),
            ),
          ),
        ),
      );
    }).pipe(Effect.withSpan("DbBootstrap.resetStackDatabase"));
    yield* initializeStackDatabase({
      target: {
        stack: opened.value.stack,
        database: opened.value.database,
        databaseServices,
        selection: { ...config.selection, ...Object.fromEntries(savedPins) },
      },
      overlay: projectCatalogOverlay(toml, workdir),
      migrations: {
        workdir,
        toml,
        experimental,
        version: input.version,
      },
    }).pipe(
      Effect.provideService(StackCatalogSetup, catalog.value),
      Effect.mapError((cause) =>
        cause instanceof MigrationChecksBlockedError
          ? cause
          : !(cause instanceof StackBootstrapError)
            ? resetFailed(cause.message)
            : cause.reason === "unavailable"
              ? new ResetLocalDbNotRunningError({ message: cause.message })
              : cause.reason === "connect"
                ? resetFailed(`failed to connect after reset: ${cause.message}`)
                : resetFailed(cause.message),
      ),
      // Restart the services stopped above unless the stack was stopped meanwhile.
      Effect.onError(() =>
        unlessOwnerGone(
          opened.value.database.status.pipe(
            Effect.flatMap(({ lifecycle }) =>
              lifecycle === "running"
                ? output
                    .raw("Resuming local stack services...\n", "stderr")
                    .pipe(Effect.andThen(opened.value.stack.composition.start))
                : leftStopped(`the local database is ${lifecycle}`),
            ),
          ),
        ).pipe(Effect.withSpan("DbBootstrap.restoreStackServices")),
      ),
    );
    yield* opened.value.stack.composition.start.pipe(
      Effect.mapError((cause) =>
        resetFailed(`failed to start local stack services: ${cause.message}`),
      ),
    );
    // Bucket creation and object seeding are owned by the CLI, not the stack runtime; the
    // gateway's lazy activation serves requests through `dormant`/`starting`, so seeding never
    // waits for `ready`. See docs/stack-commands.md#storage-and-bucket-seeding.
    const skipSeeding = (
      reason: string,
      nextStep = `Run supabase seed buckets${stackFlags} once Storage is available.`,
    ) =>
      output.raw(
        `${yellow("WARNING:")} skipped seeding storage buckets: ${reason} ${nextStep}\n`,
        "stderr",
      );
    const storage = members.find((member) => member.service === "storage");
    // The database is already rebuilt, so any typed seeding failure only warns; defects and
    // interruption still propagate.
    yield* Effect.gen(function* () {
      const context = yield* loadLocalProjectContext(workdir, (message) => resetFailed(message));
      if (!hasConfiguredBuckets(context.config)) return;
      const configFile = configFileRefOf(path, workdir, context.resolvedConfig);
      const capability = storage === undefined ? undefined : yield* storage.status;
      const decision = classifyStorageCapability(capability);
      if (decision !== "proceed") {
        yield* skipSeeding(
          describeStorageCapability(capability),
          decision === "disabled"
            ? `${enableStorageAdvice(configFile)}, run supabase stack stop${stackFlags} followed by supabase stack start${stackFlags} without -x storage, then supabase seed buckets${stackFlags}.`
            : undefined,
        );
        return;
      }
      const credentials = yield* stackStorageEndpointFor(
        opened.value.stack,
        configFile,
        stackFlags,
      );
      yield* seedBucketsRun({
        projectRef: "",
        emitSummary: false,
        interactive: false,
        yes,
        credentials,
        resolvedConfig: {
          config: context.config,
          document: context.resolvedConfig.loaded.document,
        },
        projectEnvValues: projectEnv,
        workdir,
        configFile,
      });
    }).pipe(
      Effect.catch((error) => skipSeeding(error.message, suggestionOf(error))),
      Effect.withSpan("DbBootstrap.seedStorageBuckets"),
    );
    const branch = yield* detectGitBranch(workdir);
    yield* output.raw(
      `Finished ${aqua("supabase db reset")}${branchClause(branch, aqua)}.\n`,
      "stderr",
    );
    return;
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runtimeInfo = yield* RuntimeInfo;
  const networkIdFlag = yield* NetworkIdFlag;
  // Fresh-volume migrate jobs tee stderr when `--debug` is set.
  const debug = yield* DebugFlag;

  // Error if the local db container is down.
  const dbState = yield* localDbState(spawner, fs, path, workdir);
  if (!dbState.exists) {
    return yield* notRunning();
  }
  // "Resetting local database…" then recreate + migrate + seed.
  yield* output.raw(`Resetting local database${toLogMessage(input.version)}\n`, "stderr");

  // Build the same prelude `db start`'s own handler builds (config values +
  // `resolveDbBootstrapConfig`), so the container is recreated with identical inputs.
  const inputs = yield* buildLocalDbContainerInputs(
    spawner,
    workdir,
    networkIdFlag,
    runtimeInfo.platform,
    debug,
    undefined,
    undefined,
    dbState.network,
  );
  const {
    context: { projectId, hostname, config, resolvedConfig },
    values,
    bootstrapConfig,
    networkId,
    containerOpts,
    dbContainerId,
    postgresSpecBase,
    resolvePostgresImage,
    setup,
  } = inputs;

  yield* recreateLocalDatabase(spawner, {
    fs,
    path,
    workdir,
    projectId,
    networkId,
    hostname,
    dbContainerId,
    dbPort: values.dbPort,
    containerOpts,
    // `db reset` has no `fromBackup` concept, so `postgresSpecBase` is already the whole
    // `postgresSpec` here.
    postgresSpec: postgresSpecBase,
    resolvePostgresImage,
    dbHealthTimeoutSeconds: bootstrapConfig.dbHealthTimeoutSeconds,
    version: input.version,
    // `db reset` resolves `--experimental` earlier than this prelude does, via the nested-env
    // walk above; override the prelude's own `setup.experimental` with that value so the two
    // stay consistent.
    setup: { ...setup, experimental },
  });

  /* Restart PostgREST so its schema cache matches the reset database; failures only warn. */
  const restId = serviceContainerName("rest", projectId);
  yield* Effect.gen(function* () {
    const restRunning = yield* inspectContainerState(spawner, restId).pipe(
      Effect.map((state) => state.running),
      Effect.catchIf(
        (error) => isContainerNotFoundMessage(error.message),
        () => Effect.succeed(false),
      ),
    );
    if (!restRunning) return;
    yield* restartContainer(spawner, restId);
    if (!(yield* reloadKong(spawner, projectId))) return;
    const { localKongCa } = yield* resolveStorageCredentials({ projectRef: "" });
    yield* Effect.sync(() => configureLoopbackProxyBypass());
    yield* waitForHealthyServices(spawner, [restId], {
      postgrest: {
        containerId: restId,
        apiExternalUrl: values.apiUrl,
        secretKey: values.secretKey,
      },
    }).pipe(withStorageGatewayFetch(localKongCa));
  }).pipe(
    Effect.catch((error) => {
      const suggestion = suggestionOf(error);
      const nextStep = suggestion === undefined ? "" : `\n${suggestion}`;
      return output.raw(
        `${yellow("WARNING:")} PostgREST may not serve the reset schema yet: ${error.message}${nextStep}\n`,
        "stderr",
      );
    }),
    Effect.withSpan("DbBootstrap.restartPostgrest"),
  );

  // Seed objects from supabase/buckets when storage is up; summary is suppressed since reset
  // emits its own result. See docs/stack-commands.md#storage-and-bucket-seeding.
  yield* Effect.gen(function* () {
    const storageReady = yield* awaitStorageReady(spawner, projectId);
    yield* Effect.annotateCurrentSpan("storage.ready", storageReady);
    if (!storageReady) return;
    // Non-interactive: overwrite/prune confirmations never open a TTY prompt. In text mode
    // each still prints its label and scans one stdin line (bounded) — a parsed y/n answer
    // wins, otherwise its default applies (overwrite → yes, prune → no); machine formats take
    // the defaults silently. `resolvedConfig` reuses the config already resolved via
    // `buildLocalDbContainerInputs`'s full nested-env walk, so `seedBucketsRun` never
    // independently reloads config.toml through a narrower env resolution that could reject a
    // config whose `env(VAR)` reference is backed by a non-default dotenv file. Unlike
    // `start`, this path does not pass `promptless`, so the bounded stdin scan still happens
    // here.
    yield* seedBucketsRun({
      projectRef: "",
      emitSummary: false,
      interactive: false,
      // `SUPABASE_YES` set in `supabase/.env` auto-confirms the bucket overwrite/prune
      // prompts.
      yes,
      resolvedConfig: { config, document: resolvedConfig.loaded.document },
      // The same nested-dotenv walk already resolved for `yes`/`experimental` above.
      projectEnvValues: projectEnv,
      configFile: configFileRefOf(path, workdir, resolvedConfig),
    }).pipe(
      // An invalid bucket entry (bad name, unparseable `file_size_limit`, …) can't abort here —
      // recreate already dropped/rebuilt the DB — so warn and skip buckets instead.
      Effect.catchTag("SeedConfigLoadError", (error) =>
        output.raw(
          `${yellow("WARNING:")} skipped seeding storage buckets: ${error.message}\n`,
          "stderr",
        ),
      ),
    );
  }).pipe(Effect.withSpan("DbBootstrap.seedStorageBuckets"));

  const branch = yield* detectGitBranch(workdir);
  yield* output.raw(
    `Finished ${aqua("supabase db reset")}${branchClause(branch, aqua)}.\n`,
    "stderr",
  );
});
