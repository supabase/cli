import { Data, Effect, FileSystem, Option, Path, Redacted } from "effect";
import type { DatabaseInstance, ServiceCreationInput, Stack } from "@supabase/stack/effect";
import type { ArtifactPin } from "@supabase/stack/internal/artifacts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { restartLocalStackSuggestion, startLocalStackSuggestion } from "./connect-errors.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { toUserFacingDatabaseUrl } from "./postgres-url.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { LocalDbRunningError } from "./db-bootstrap/local-db-running.ts";
import { currentStackBackend } from "./stack-backend.ts";
import { StackApi } from "./stack-api.ts";
import {
  describeStackSelector,
  selectedStack,
  sharedMemorySuggestion,
  unmatchedStackIdAdvice,
  type StackSelectorFlags,
  StackTargetError,
  StackTargetResolver,
  stackTargetResolverLayer,
} from "./stack-target.ts";
import { loadStackConfig } from "./stack-config.ts";
import { lockedSelection } from "./stack-lock.ts";
import { requestedListenAddress, wideListenAddressWarning } from "./stack-listen-address.ts";
import { readDbConfig } from "./db-config.read.ts";
import { leavesMigrationsApplied, MigrationChecksBlockedError } from "./migration-checks.ts";
import { catalogDatabaseServices } from "./stack-catalog-setup.ts";
import { resolveExperimentalWithProjectEnv } from "./global-flags.ts";
import {
  applyStackWebhooksOnly,
  initializeStackDatabase,
  projectCatalogOverlay,
} from "./stack-bootstrap.ts";
import { automaticRuntimeNotice, selectStackRuntime, type StackRuntime } from "./stack-runtime.ts";
import { Output } from "../shared/output/output.service.ts";
import type { PgConnInput } from "./db-connection.service.ts";

type Settings = CommandSettings["Service"];

/** What reading the project's selected stack needs. */
type ProjectStackServices =
  | CommandSettings
  | StackApi
  | FileSystem.FileSystem
  | Path.Path
  | StackSelectorFlags;

const stateRoot = (settings: Settings, path: Path.Path) =>
  path.join(settings.supabaseHome, "stacks");
const cacheRoot = (settings: Settings, path: Path.Path) =>
  path.join(settings.supabaseHome, "cache", "stack");
const notRunning = (message = "The local stack is not running.") =>
  new LocalDbRunningError({ message });
/** The project has no ready stack; names the root `supabase start` should run in. */
const projectNotRunning = (projectRoot: string) =>
  new LocalDbRunningError({
    message: "The local stack is not running.",
    suggestion: startLocalStackSuggestion(projectRoot),
  });
/** The project's stack is partly up, a state `supabase start` refuses until it is stopped. */
const projectPartlyRunning = (projectRoot: string) =>
  new LocalDbRunningError({
    message: "The local stack is only partly running.",
    suggestion: restartLocalStackSuggestion(projectRoot),
  });
const unavailable = (cause: { readonly message: string; readonly suggestion?: string }) =>
  cause instanceof LocalDbRunningError
    ? cause
    : new LocalDbRunningError({
        message: cause.message,
        ...(cause.suggestion === undefined ? {} : { suggestion: cause.suggestion }),
        cause,
      });
const startFailed = (cause: { readonly message: string; readonly suggestion?: string }) => {
  const suggestion = cause.suggestion ?? sharedMemorySuggestion(cause.message);
  return new LocalDbRunningError({
    message: `failed to start local database: ${cause.message}`,
    ...(suggestion === undefined ? {} : { suggestion }),
    cause,
  });
};

type StackInstances = Effect.Success<Stack["services"]["list"]>;

const databaseFor = (instances: StackInstances): DatabaseInstance | undefined =>
  instances.find((instance): instance is DatabaseInstance => instance.service === "database");

/** A stopped or missing stack that `--stack` or `SUPABASE_STACK` selected. */
const selectedNotRunning = (
  selected: { readonly label: string; readonly flags: string },
  state: string,
) =>
  new LocalDbRunningError({
    message: `The local stack ${selected.label} ${state}.`,
    suggestion: `Run supabase start ${selected.flags}.`,
  });

/**
 * The project's selected stack, or its default stack when nothing selects one. A selected stack
 * that does not exist fails unless `createSelected` (`db start`) will create it.
 */
const stackForProject = Effect.fn("StackLocalDatabase.stackForProject")(function* (
  options: { readonly createSelected?: boolean } = {},
) {
  const settings = yield* CommandSettings;
  const selected = yield* selectedStack;
  const target = yield* Effect.service(StackTargetResolver).pipe(
    Effect.flatMap((resolver) =>
      resolver.resolve({ projectRoot: settings.workdir, runtime: "auto", ...selected }),
    ),
    Effect.provide(stackTargetResolverLayer),
  );
  const named = describeStackSelector(selected);
  if (target.definition === undefined && named !== undefined && options.createSelected !== true) {
    const unmatched = unmatchedStackIdAdvice(selected.stack);
    return yield* unmatched === undefined
      ? selectedNotRunning(named, "does not exist for this project")
      : new LocalDbRunningError(unmatched);
  }
  return {
    name: target.name,
    named,
    saved: target.definition,
    hostRunning: target.hostRunning,
  };
});

const openProjectStack = Effect.fn("StackLocalDatabase.openProject")(function* () {
  const api = yield* StackApi;
  const settings = yield* CommandSettings;
  const path = yield* Path.Path;
  const { named, saved } = yield* stackForProject();
  const stack =
    saved === undefined
      ? Option.none<Stack>()
      : Option.some(
          yield* api.open({
            id: saved.id,
            stateRoot: stateRoot(settings, path),
            cacheRoot: cacheRoot(settings, path),
          }),
        );
  return { named, stack };
});

const databaseFromStack = Effect.fn("StackLocalDatabase.database")(function* (stack: Stack) {
  const composition = yield* stack.composition.describe;
  const members = yield* Effect.forEach(composition.members, ({ id }) => stack.services.get(id));
  return databaseFor(members);
});

type ReadyStack = { readonly stack: Stack; readonly database: DatabaseInstance };

/** The primary database and its status; none for the status when its owner is not reachable. */
const observeDatabase = Effect.fn("StackLocalDatabase.observe")(function* (stack: Stack) {
  const database = yield* databaseFromStack(stack);
  if (database === undefined) return undefined;
  const observation = yield* database.status.pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason === "owner-unavailable",
      () => Effect.succeedNone,
    ),
  );
  return { database, observation };
});

const databaseReady = Effect.fn("StackLocalDatabase.ready")(function* (stack: Stack) {
  const observed = yield* observeDatabase(stack);
  if (
    observed === undefined ||
    Option.isNone(observed.observation) ||
    observed.observation.value.lifecycle !== "running" ||
    observed.observation.value.health !== "healthy"
  )
    return Option.none<ReadyStack>();
  return Option.some({ stack, database: observed.database });
});

/** Whether the stack's primary database is absent, stopped, or has no reachable owner. */
const databaseStopped = Effect.fn("StackLocalDatabase.stopped")(function* (stack: Stack) {
  const observed = yield* observeDatabase(stack);
  return (
    observed === undefined ||
    Option.isNone(observed.observation) ||
    observed.observation.value.lifecycle === "stopped"
  );
});

/**
 * Whether every service is stopped with wake off: the state `supabase start` starts a saved stack
 * from. Any other state without a running database is partial, and `start` refuses it.
 */
export const servicesFullyStopped = (
  statuses: ReadonlyArray<{ readonly lifecycle: string; readonly wakeEnabled: boolean }>,
) => statuses.every(({ lifecycle, wakeEnabled }) => lifecycle === "stopped" && !wakeEnabled);

/**
 * Whether the project's stack exists with its database not running while it is not fully stopped,
 * so `supabase start` would refuse it. Any failure to tell answers false: the caller then gives
 * the plain start advice, as it did before this check.
 */
const projectStackPartlyUp = Effect.gen(function* () {
  const { stack } = yield* openProjectStack();
  if (Option.isNone(stack)) return false;
  const composition = yield* stack.value.composition.describe;
  const members = yield* Effect.forEach(composition.members, ({ id }) =>
    stack.value.services.get(id),
  );
  const statuses = yield* Effect.forEach(members, (member) => member.status);
  const database = databaseFor(members);
  const databaseStatus = statuses.find(({ id }) => id === database?.id);
  return databaseStatus?.lifecycle !== "running" && !servicesFullyStopped(statuses);
}).pipe(Effect.orElseSucceed(() => false));

/** Opens the registered project stack without starting its owner; a selected one must not be stopped. */
export const stackOpenProjectBy = <E>(
  onFailure: (cause: { readonly message: string; readonly suggestion?: string }) => E,
) =>
  Effect.gen(function* () {
    const { named, stack } = yield* openProjectStack();
    if (named !== undefined && Option.isSome(stack) && (yield* databaseStopped(stack.value)))
      return yield* selectedNotRunning(named, "is not running");
    return stack;
  }).pipe(Effect.mapError(onFailure));

/** The project stack when its primary database is healthy; a selected stack that is not fails instead. */
export const stackOpenReadyProject = Effect.gen(function* () {
  const { named, stack } = yield* openProjectStack().pipe(Effect.mapError(unavailable));
  const ready = Option.isNone(stack)
    ? Option.none<ReadyStack>()
    : yield* databaseReady(stack.value);
  if (Option.isNone(ready) && named !== undefined)
    return yield* selectedNotRunning(named, "is not running");
  return ready;
});

/** Fails when `--stack` or `SUPABASE_STACK` selects a stack that does not exist. */
export const stackRequireSelected = Effect.gen(function* () {
  const selected = yield* selectedStack;
  if (describeStackSelector(selected) === undefined) return;
  yield* stackForProject();
}).pipe(Effect.mapError(unavailable));

/** The saved project stack's runtime as a hint; an absent or unreadable stack yields none. */
export const stackProjectRuntime = stackForProject().pipe(
  Effect.map(({ saved }) => saved?.runtime),
  Effect.orElseSucceed(() => undefined),
);

export class StackRuntimeUnavailableError extends Data.TaggedError("StackRuntimeUnavailableError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

const RUNTIME_UNAVAILABLE = new StackRuntimeUnavailableError({
  message: "Could not determine the stack runtime.",
  suggestion: "Start the stack, or start with --runtime docker.",
});

export const stackRequireProjectRuntime: Effect.Effect<
  StackRuntime,
  StackRuntimeUnavailableError,
  ProjectStackServices
> = stackProjectRuntime.pipe(
  Effect.filterOrFail(
    (runtime) => runtime !== undefined,
    () => RUNTIME_UNAVAILABLE,
  ),
);

/** Reads the database artifact pin from the saved database definition. */
export const stackProjectDatabasePin: Effect.Effect<
  ArtifactPin | undefined,
  never,
  ProjectStackServices
> = Effect.gen(function* () {
  const opened = yield* openProjectStack().pipe(
    Effect.map(({ stack }) => stack),
    Effect.orElseSucceed(() => Option.none<Stack>()),
  );
  if (Option.isNone(opened)) return undefined;
  const database = yield* databaseFromStack(opened.value).pipe(
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
  if (database === undefined) return undefined;
  const status = yield* database.status.pipe(Effect.option, Effect.map(Option.getOrUndefined));
  return status?.config.service === "database" ? status.config.pin : undefined;
}).pipe(Effect.scoped);

export class StackNativeEngineError extends Data.TaggedError("StackNativeEngineError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

export const stackRejectNativeDockerDiffEngine = (
  flag: string,
): Effect.Effect<void, StackNativeEngineError> =>
  Effect.gen(function* () {
    if ((yield* currentStackBackend).kind === "stack")
      return yield* new StackNativeEngineError({
        message: `The stack backend only supports the pg-delta engine. Do not pass ${flag}; set SUPABASE_EXPERIMENTAL_STACK_ENABLED=0.`,
      });
  });

const stackLocalDatabaseUrl: Effect.Effect<string, LocalDbRunningError, ProjectStackServices> =
  Effect.gen(function* () {
    const opened = yield* stackOpenReadyProject.pipe(Effect.mapError(unavailable));
    if (Option.isNone(opened)) {
      const projectRoot = (yield* CommandSettings).workdir;
      return yield* (yield* projectStackPartlyUp)
        ? projectPartlyRunning(projectRoot)
        : projectNotRunning(projectRoot);
    }
    const status = yield* opened.value.database.status.pipe(Effect.mapError(unavailable));
    const endpoint = status.endpoints.find(({ name }) => name === "sql");
    if (status.config.service !== "database")
      return yield* notRunning("The local stack primary service is not a database.");
    if (endpoint === undefined)
      return yield* notRunning("The local stack database SQL endpoint is unavailable.");
    return toUserFacingDatabaseUrl({
      host: endpoint.host,
      port: endpoint.port,
      password: Redacted.value(status.config.config.databasePassword),
    });
  }).pipe(Effect.scoped);

export const stackLocalDatabaseConn: Effect.Effect<
  PgConnInput,
  LocalDbRunningError,
  ProjectStackServices
> = stackLocalDatabaseUrl.pipe(
  Effect.flatMap((url) => parseConnectionString(url)),
  Effect.filterOrFail(
    (conn) => conn !== undefined,
    () => notRunning("failed to parse stack database URL"),
  ),
  Effect.mapError(unavailable),
);

/**
 * Starts the database and waits for readiness. When the preload guard rejects the start, the
 * database is stopped so the next start can rebind it once the config is fixed. That holds even if
 * another command launched it: the guard means it cannot run with this config at all. Any other
 * failure, such as a readiness timeout, leaves it to the owner's later re-checks.
 */
export const startDatabaseOrStop = (database: Pick<DatabaseInstance, "start" | "ready" | "stop">) =>
  database.start.pipe(
    Effect.andThen(database.ready),
    Effect.tapError((error) =>
      error.kind === "preload-excluded" ? database.stop.pipe(Effect.ignore) : Effect.void,
    ),
  );

/**
 * Starts or resumes the primary database, initializing the catalog on first creation. A selected
 * stack that does not exist yet is created only with `createSelected` (`db start`). The owner is
 * launched here on the configured `[local] listen_address` (loopback on native when unset), and
 * the result carries the wide-listen warning for the caller to print after its own success output.
 * A command that only needs the database up passes `adoptRunningOwner` to use a running owner on
 * whatever address it listens on, instead of failing when that differs from the configured one.
 * When the start fails or is interrupted, an owner this call launched is stopped; one it attached
 * to is left running.
 */
export const stackEnsurePostgresOnlyStarted = Effect.fn(
  "StackLocalDatabase.ensurePostgresOnlyStarted",
)(function* (
  options: { readonly createSelected?: boolean; readonly adoptRunningOwner?: boolean } = {},
) {
  const api = yield* StackApi;
  const settings = yield* CommandSettings;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const output = yield* Output;
  /* Checked before the config load, which can resolve and write supabase/supabase.lock. */
  const {
    name,
    named,
    saved: existing,
    hostRunning,
  } = yield* stackForProject(options).pipe(
    Effect.mapError((cause) =>
      cause instanceof StackTargetError && cause.reason !== "flags"
        ? startFailed(cause)
        : unavailable(cause),
    ),
  );
  // The runtime is known before the config loads, so a container runtime with
  // `listen_address = "127.0.0.1"` fails before the lock is written.
  const runtime: StackRuntime =
    existing?.runtime ??
    (yield* selectStackRuntime(undefined).pipe(
      Effect.mapError(
        (error) =>
          new LocalDbRunningError({
            message: `failed to start local database: ${error.message}`,
            daemonDown: true,
            suggestion: error.suggestion,
          }),
      ),
    ));
  const config = yield* loadStackConfig(settings.workdir, {
    runtime,
    selection: lockedSelection({ frozen: false, output }),
  }).pipe(Effect.mapError(startFailed));
  const toml = yield* readDbConfig(fs, path, settings.workdir).pipe(Effect.mapError(startFailed));
  const experimental = yield* resolveExperimentalWithProjectEnv({ ...toml.projectEnv });
  const keys =
    existing === undefined ? yield* config.keys.pipe(Effect.mapError(startFailed)) : undefined;
  const listenAddress =
    options.adoptRunningOwner === true && hostRunning
      ? undefined
      : requestedListenAddress(runtime, config.listenAddress);
  /* A stack that already exists resolves its services before an owner launches, so a database
     disabled in the config never leaves one behind. */
  const resolveCreations = (stackId: string) =>
    Effect.gen(function* () {
      const creations = yield* config.creations(stackId);
      const databaseCreation = creations.find(
        (creation): creation is Extract<ServiceCreationInput, { service: "database" }> =>
          creation.service === "database",
      );
      if (databaseCreation === undefined)
        return yield* startFailed({ message: "database is disabled in the local configuration" });
      return { creations, databaseCreation };
    }).pipe(Effect.mapError(startFailed));
  const resolvedBeforeLaunch =
    existing === undefined ? undefined : yield* resolveCreations(existing.id);
  const stack =
    existing === undefined
      ? yield* api
          .create({
            projectRoot: settings.workdir,
            ...(name === undefined ? {} : { name }),
            stateRoot: stateRoot(settings, path),
            cacheRoot: cacheRoot(settings, path),
            runtime,
            startOwner: true,
            ...(listenAddress === undefined ? {} : { listenAddress }),
          })
          .pipe(Effect.mapError(startFailed))
      : yield* api
          .open({
            id: existing.id,
            stateRoot: stateRoot(settings, path),
            cacheRoot: cacheRoot(settings, path),
            startOwner: true,
            ...(listenAddress === undefined ? {} : { listenAddress }),
          })
          .pipe(Effect.mapError(startFailed));
  const launchedOwner = existing === undefined || !hostRunning;
  const proceed = Effect.gen(function* () {
    if (existing === undefined) {
      const notice = automaticRuntimeNotice(
        undefined,
        runtime,
        named === undefined ? "" : ` ${named.flags}`,
      );
      if (notice !== undefined) yield* output.info(notice);
    }
    // Read before the start, so a failed read cannot follow the caller's success output.
    const warning = yield* wideListenAddressWarning(stack, runtime).pipe(
      Effect.mapError(startFailed),
    );
    const { creations, databaseCreation } =
      resolvedBeforeLaunch ?? (yield* resolveCreations(stack.id));
    const currentDatabase = yield* databaseFromStack(stack).pipe(Effect.mapError(startFailed));
    if (currentDatabase !== undefined) {
      const planned = yield* stack.composition
        .plan([databaseCreation])
        .pipe(Effect.mapError(startFailed));
      if (
        planned.some(
          (entry) =>
            entry.id === currentDatabase.id &&
            entry.change === "incompatible" &&
            entry.paths.includes("pin"),
        )
      )
        return yield* startFailed({
          message: `The requested database version does not match the saved stack binding. Recreate the local database: supabase stack destroy --stack ${stack.id}`,
        });
      const savedCredentials = yield* stack.credentials.get.pipe(Effect.mapError(startFailed));
      if (
        savedCredentials !== undefined &&
        ((databaseCreation.config.jwtSecret !== undefined &&
          Redacted.value(databaseCreation.config.jwtSecret) !== savedCredentials.jwtSecret) ||
          (databaseCreation.config.rootKey !== undefined &&
            Redacted.value(databaseCreation.config.rootKey) !== savedCredentials.postgresRootKey))
      )
        return yield* startFailed({
          message: "The configured credentials conflict with the saved stack credentials",
        });
      // Read from the saved creation: an incompatible plan lists only the endpoint paths.
      const savedCreation = existing?.instances.find(
        ({ id }) => id === currentDatabase.id,
      )?.creation;
      const preloadKey = (config: {
        readonly excludedPreloadLibraries?: ReadonlyArray<string> | undefined;
        readonly plpgsqlCheckPreload?: string | undefined;
      }) =>
        JSON.stringify([
          config.excludedPreloadLibraries ?? [],
          config.plpgsqlCheckPreload ?? "shared",
        ]);
      const preloadChanged =
        savedCreation?.service === "database" &&
        preloadKey(savedCreation.config) !== preloadKey(databaseCreation.config);
      if (Option.isSome(yield* databaseReady(stack).pipe(Effect.mapError(startFailed)))) {
        if (preloadChanged)
          yield* output.info(
            `The preload settings changed but the running database keeps the ones it started with. Run \`supabase stack stop --stack ${stack.id}\`, then \`supabase stack start --stack ${stack.id}\` to apply them.`,
          );
        yield* applyStackWebhooksOnly(currentDatabase, toml.webhooksEnabled, stack.id).pipe(
          Effect.mapError(startFailed),
        );
        return { status: "already-running" as const, warning };
      }
      if (
        preloadChanged &&
        planned.some((entry) => entry.id === currentDatabase.id && entry.change === "incompatible")
      )
        return yield* startFailed({
          message: `The database port and its preload settings ([local.services.database] exclude_preload_libraries, plpgsql_check_preload) changed together. Run \`supabase stack stop --stack ${stack.id}\`, then \`supabase stack start --stack ${stack.id}\` to apply both.`,
        });
      const rebind =
        preloadChanged ||
        planned.some(
          (entry) =>
            entry.id === currentDatabase.id &&
            entry.change === "changed" &&
            entry.paths.includes("pin"),
        );
      // A stopped database starts the selected pin and preload list; the instance id and its data stay.
      const database = rebind
        ? databaseFor(
            yield* stack.composition
              .supabase([databaseCreation], {
                reuseIds: [currentDatabase.id],
                retainMembers: true,
              })
              .pipe(Effect.mapError(startFailed)),
          )
        : currentDatabase;
      if (database === undefined)
        return yield* startFailed({ message: "stack did not rebind the database instance" });
      yield* startDatabaseOrStop(database).pipe(Effect.mapError(startFailed));
      yield* applyStackWebhooksOnly(database, toml.webhooksEnabled, stack.id).pipe(
        Effect.mapError(startFailed),
      );
      return { status: "started" as const, warning };
    }
    const existingDatabase = yield* stack.services.list.pipe(Effect.mapError(startFailed));
    if (databaseFor(existingDatabase) !== undefined)
      return yield* startFailed({
        message:
          "A standalone database exists outside the saved stack composition. Destroy the standalone database before starting this stack.",
      });
    const effectiveKeys = keys ?? (yield* config.keys.pipe(Effect.mapError(startFailed)));
    const [database] = yield* stack.composition
      .supabase([databaseCreation], { keys: effectiveKeys })
      .pipe(Effect.mapError(startFailed));
    if (database === undefined || database.service !== "database")
      return yield* startFailed({ message: "stack did not create a database instance" });
    return yield* Effect.gen(function* () {
      yield* database.start.pipe(Effect.mapError(startFailed));
      yield* database.ready.pipe(Effect.mapError(startFailed));
      const credentials = yield* stack.credentials.get.pipe(Effect.mapError(startFailed));
      if (credentials === undefined)
        return yield* startFailed({ message: "stack credentials were not saved" });
      yield* initializeStackDatabase({
        target: {
          stack,
          database,
          databaseServices: catalogDatabaseServices(creations),
          selection: config.selection,
        },
        overlay: projectCatalogOverlay(toml, settings.workdir),
        migrations: { workdir: settings.workdir, toml, experimental },
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof MigrationChecksBlockedError ? cause : startFailed(cause),
        ),
      );
      return { status: "started" as const, warning };
    }).pipe(
      // A failed end-state security check leaves the new database running with its migrations.
      Effect.onError((cause) =>
        leavesMigrationsApplied(cause)
          ? Effect.void
          : database.destroy.pipe(
              Effect.tapError((cause) =>
                output.raw(
                  `Failed to destroy newly created database ${database.id}: ${cause.message}. Run supabase stack destroy --stack ${stack.id} to remove the incomplete stack before retrying.\n`,
                  "stderr",
                ),
              ),
              Effect.ignore,
            ),
      ),
    );
  });
  return yield* launchedOwner
    ? proceed.pipe(
        // The stack host keeps running too, so the database a failed security check left stays up.
        Effect.onError((cause) =>
          leavesMigrationsApplied(cause)
            ? Effect.void
            : stack.stop.pipe(
                Effect.catch((cause) =>
                  output.raw(
                    `Failed to stop stack host ${stack.id}: ${cause.message}. Run supabase stack stop --stack ${stack.id} to stop it.\n`,
                    "stderr",
                  ),
                ),
              ),
        ),
      )
    : proceed;
});
