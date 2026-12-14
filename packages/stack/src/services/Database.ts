import { withAttemptCount } from "../internal/attempts.ts";
import { reserveNativePort, type PortError } from "../Ports.ts";
import { PgClient } from "@effect/sql-pg";
import {
  Config,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ChildProcessSpawner as ChildProcessSpawnerService } from "effect/process/ChildProcessSpawner";
import { HttpClient } from "effect/http";
import {
  slimImageMirrors,
  prepareNativeArtifact,
  resolveArtifact,
  useNativeArtifact,
  type ArtifactPin,
  type PreparedNativeArtifact,
} from "../Artifacts.ts";
import {
  makeContainerRuntime,
  type ContainerProcess,
  type ContainerResources,
  type ContainerRuntime,
  type EngineTarget,
  type HostGateway,
} from "../runtime/Container.ts";
import { DatabaseBootstrapError, runDatabaseBootstrap } from "../runtime/DatabaseBootstrap.ts";
import {
  ensureInternalDatabase,
  makeDatabaseSessionFromSqlClient,
} from "../runtime/PostgresDatabaseSession.ts";
import {
  mapToServiceError,
  processExit,
  publishProcessLogs,
  runtimeSessionFromContainer,
  launchOutputPublisher,
  type LaunchOutput,
} from "../runtime/Session.ts";
import {
  ServiceError,
  ServiceLaunchError,
  type RuntimeSession,
  type ServiceDefinition,
  type ServiceInstanceContext,
  type ServiceLaunchContext,
} from "../Service.ts";
import {
  defaultNativeProcessLauncher,
  spawnNativeProcess,
  type NativeProcess,
  type NativeProcessIdentity,
  type NativeProcessSpec,
} from "../runtime/NativeProcess.ts";
import type { StackId } from "../identity/StackId.ts";
import {
  acquireNativeRuntimeRoot,
  nativeSocketDirectoryPath,
  removeNativeSocketDirectory,
  handOverNativePostgresFiles,
  openNativePostgresInstance,
  resolveNativePostgresUser,
  type PasswdEntry,
} from "../runtime/postgres-user.ts";
import { EndpointIntent, serviceCreation, type CatalogLogs } from "./Recipe.ts";
import * as Environment from "../namespace/Environment.ts";
import { containerInstancePath, destroyOwnedRoot } from "../namespace/Paths.ts";
import { DEFAULT_POSTGRES_ROOT_KEY } from "../Defaults.ts";
import {
  instanceSnapshotsDirectory,
  makeDatabaseSnapshots,
  type SnapshotScope,
} from "./DatabaseSnapshot.ts";
import type { DockerHelperRegistry } from "../storage/DockerHelperRegistry.ts";
import { planPreload } from "../internal/preload.ts";
import {
  makeDockerDatabaseStorage,
  type DockerDatabaseStorage,
  type DockerDatabaseStorageError,
} from "../storage/DockerDatabaseStorage.ts";
import {
  DatabaseDataState,
  DatabaseReadyMarker,
  databaseIdentity,
  databaseIdentityMismatch,
  databaseReadyMarkerFile,
  readDatabaseDataState,
  readDatabaseIdentity,
  recordDatabaseIdentity,
  recreateStackAdvice,
} from "../internal/database-reuse.ts";
import {
  removeSchemaWriters,
  schemaWriterLockFiles,
  schemaWritersFile,
  withSchemaWriterLeases,
} from "../internal/schema-writers.ts";

export const DatabaseConfig = Schema.Struct({
  databasePassword: Schema.Redacted(Schema.String),
  jwtSecret: Schema.Redacted(Schema.String),
  jwtExpiry: Schema.Finite,
  healthTimeoutMs: Schema.optionalKey(Schema.Finite),
  /** When 0, the database is disposable: reduced durability and pg_cron's default mode. */
  stopGraceSeconds: Schema.optionalKey(Schema.Finite),
  rootKey: Schema.optionalKey(Schema.Redacted(Schema.String)),
  settings: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  ),
  /** Libraries removed from the build's `shared_preload_libraries`; protected ones are ignored. */
  excludedPreloadLibraries: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * `session` moves a shipped, non-excluded plpgsql_check from `shared_preload_libraries` to
   * `session_preload_libraries`; absent or `shared` keeps the build's placement.
   */
  plpgsqlCheckPreload: Schema.optionalKey(Schema.Literals(["session", "shared"])),
});

/** supautils guards roles; the others back extensions the base schema or an OrioleDB build creates. */
const PROTECTED_PRELOAD_LIBRARIES: ReadonlySet<string> = new Set([
  "supautils",
  "orioledb",
  "pg_stat_statements",
  "pgsodium",
  "supabase_vault",
]);
/**
 * Extensions that stop working once their library leaves `shared_preload_libraries`. An empty list
 * means nothing breaks: the library loads on demand, backs no extension, or (pg_partman_bgw) only
 * runs an optional worker. Unlisted libraries fall back to an extension of the same name.
 */
const PRELOAD_LIBRARY_EXTENSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  plpgsql: [],
  plpgsql_check: [],
  auto_explain: [],
  plan_filter: [],
  pg_partman_bgw: [],
};

const excludedPreloadLibraries = (config: DatabaseConfig): ReadonlyArray<string> =>
  (config.excludedPreloadLibraries ?? []).filter(
    (library) => !PROTECTED_PRELOAD_LIBRARIES.has(library),
  );

const rewritesPreload = (config: DatabaseConfig): boolean =>
  excludedPreloadLibraries(config).length > 0 || config.plpgsqlCheckPreload === "session";

const planPreloadFor = (
  probed: { readonly shared: string; readonly session: string },
  config: DatabaseConfig,
  extraShared: ReadonlyArray<string>,
) =>
  planPreload(
    probed,
    {
      excluded: excludedPreloadLibraries(config),
      plpgsqlCheckSession: config.plpgsqlCheckPreload === "session",
    },
    extraShared,
  );

// Health reconciles role passwords as supabase_admin over the socket, including after a configured
// password change and before any TCP password is valid, so only the socket trusts that role. The
// private loopback listener behind the SQL endpoint requires a password for every role.
const NATIVE_HBA_RULES = [
  "local all supabase_admin trust",
  "local all all scram-sha-256",
  "host all all 127.0.0.1/32 scram-sha-256",
  "",
].join("\n");

export interface DatabaseConfig extends Schema.Schema.Type<typeof DatabaseConfig> {}

/** A database's configuration with the artifact pin its creation selected. */
export interface PinnedDatabaseConfig extends DatabaseConfig {
  readonly pin: ArtifactPin;
  readonly container?: ContainerResources;
}

/** Joins a database creation's pin, container limits and configuration into what the component runs. */
export const pinnedDatabaseConfig = (creation: {
  readonly pin: ArtifactPin;
  readonly config: DatabaseConfig;
  readonly container?: ContainerResources;
}): PinnedDatabaseConfig => ({
  ...creation.config,
  pin: creation.pin,
  ...(creation.container === undefined ? {} : { container: creation.container }),
});

export const DatabaseEndpoints = Schema.Struct({ sql: Schema.optionalKey(EndpointIntent) });
export interface DatabaseEndpoints extends Schema.Schema.Type<typeof DatabaseEndpoints> {}
export const DatabaseCreation = serviceCreation("database", DatabaseConfig, DatabaseEndpoints);
export interface DatabaseCreation extends Schema.Schema.Type<typeof DatabaseCreation> {}

export type DatabaseRuntime = "native" | "docker" | "podman";

export interface BackendEndpoint {
  readonly kind: "tcp";
  readonly host: "127.0.0.1";
  readonly port: number;
}

/** Where health logs in: the loopback endpoint, or the socket directory for native PostgreSQL. */
interface HealthEndpoint {
  readonly host: string;
  readonly port: number;
}

export class DatabaseError extends Data.TaggedError("DatabaseError")<{
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface DatabaseOptions {
  readonly stackId: StackId | string;
  readonly instanceId: string;
  /** Project folder name; the container runtime sanitizes it into names and grouping labels. */
  readonly project?: string;
  readonly root: string;
  readonly cacheRoot: string;
  readonly runtime: DatabaseRuntime;
  /** Reuses one volume helper across databases in this host. */
  readonly helpers?: DockerHelperRegistry;
  /** Shares one host-gateway probe across this host's container runtimes. */
  readonly hostGateway?: HostGateway;
  /** Claims the native private port across this user's stacks until the ambient scope closes. */
  readonly claimNativePort: (
    key: string,
    port: number,
  ) => Effect.Effect<boolean, PortError, Scope.Scope>;
  /** The engine endpoint and identity the owner resolved once at startup; absent when native. */
  readonly engineTarget?: EngineTarget;
}

export interface DatabaseComponent {
  readonly definition: ServiceDefinition<PinnedDatabaseConfig>;
  readonly resetData: (
    context: ServiceInstanceContext<PinnedDatabaseConfig>,
  ) => Effect.Effect<void, ServiceError>;
  readonly saveSnapshot: (
    context: ServiceInstanceContext<PinnedDatabaseConfig>,
    key: string,
    scope: SnapshotScope,
  ) => Effect.Effect<void, ServiceError>;
  readonly restoreSnapshot: (
    context: ServiceInstanceContext<PinnedDatabaseConfig>,
    key: string,
    scope: SnapshotScope,
  ) => Effect.Effect<boolean, ServiceError>;
  readonly endpoint: Effect.Effect<BackendEndpoint, DatabaseError>;
  readonly logs: CatalogLogs;
}

const errorFor = mapToServiceError;

const postgresArguments = (config: DatabaseConfig): Array<string> => {
  const configured = new Set(Object.keys(config.settings ?? {}).map((key) => key.toLowerCase()));
  const settings = Object.entries(config.settings ?? {}).flatMap(([key, value]) => [
    "-c",
    `${key}=${String(value)}`,
  ]);
  // Shadow databases are discarded, so they can use reduced-durability settings.
  if (config.stopGraceSeconds === 0)
    for (const setting of ["fsync=off", "synchronous_commit=off", "full_page_writes=off"])
      if (!configured.has(setting.slice(0, setting.indexOf("=")))) settings.push("-c", setting);
  return settings;
};

const databaseError = (operation: string, cause: unknown): DatabaseError =>
  new DatabaseError({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

const describePostgresExit = (code: number) => `PostgreSQL exited with code ${code}`;

/** Exported for the cross-cutting pin test in {@link "../runtime/Container.integration.test.ts"}. */
export const reconcileContainerPassword = Effect.fn("Database.reconcileContainerPassword")(
  function* (
    target: EngineTarget,
    id: string,
    password: Redacted.Redacted<string>,
    spawner: ChildProcessSpawnerService["Service"],
  ) {
    const args = [
      "exec",
      "-i",
      id,
      "/opt/postgres/bin/psql",
      "-h",
      "/tmp",
      "-p",
      "5432",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
    ];
    yield* Effect.annotateCurrentSpan({
      "process.executable.name": target.engine,
      "process.arg_count": args.length,
    });
    // Each retry overwrites `process.exit_code`, so the span reports the last attempt's status.
    return yield* withAttemptCount(
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(target.engine, [...target.argv, ...args], { stdin: "pipe" }),
          );
          const statement = `BEGIN; SET LOCAL log_statement = 'none'; SET LOCAL log_min_error_statement = 'panic'; SET LOCAL log_min_duration_statement = -1; SET LOCAL log_min_duration_sample = -1; SET LOCAL standard_conforming_strings = on; ALTER ROLE supabase_admin PASSWORD '${Redacted.value(password).replaceAll("'", "''")}'; COMMIT;`;
          const [, , , code] = yield* Effect.all(
            [
              Stream.make(new TextEncoder().encode(statement)).pipe(Stream.run(child.stdin)),
              child.stdout.pipe(Stream.runDrain),
              child.stderr.pipe(Stream.runDrain),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          yield* Effect.annotateCurrentSpan("process.exit_code", Number(code));
          if (Number(code) !== 0)
            return yield* errorFor("health", "Local database credential setup has not succeeded");
        }),
      ),
      (counted) =>
        counted.pipe(
          Effect.mapError(() => errorFor("health", "Local database credential setup failed")),
          Effect.retry(Schedule.spaced("250 millis")),
        ),
      { traced: true },
    );
  },
);

/** Idempotent readiness reconciliation, so a session also re-runs it as its probe. */
/** Fails when an installed extension needs a library the exclusion removed from the preload list. */
const preloadGuard = Effect.fn("Database.preloadGuard")(function* <E>(
  client: PgClient.PgClient,
  guarded: ReadonlyArray<string>,
  connect: (database: string) => Layer.Layer<PgClient.PgClient, E>,
) {
  const installedIn = (database: PgClient.PgClient) =>
    database.unsafe<{ readonly extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = ANY($1)",
      [guarded],
    );
  // template1 seeds every new database, so it counts; template0 never takes extensions.
  const databases = yield* client.unsafe<{
    readonly datname: string;
    readonly datallowconn: boolean;
  }>("SELECT datname, datallowconn FROM pg_database WHERE datname <> 'template0'");
  yield* Effect.annotateCurrentSpan({ "preload_guard.database_count": databases.length });
  const closed = databases.filter(({ datallowconn }) => !datallowconn);
  if (closed.length > 0)
    return yield* errorFor(
      "bootstrap",
      `Databases ${closed.map(({ datname }) => datname).join(", ")} do not allow connections, so their extensions cannot be checked against [local.services.database] exclude_preload_libraries; allow connections to them or remove the exclusions`,
      "preload-excluded",
    );
  const installed = yield* Effect.forEach(databases, ({ datname }) =>
    (datname === "postgres"
      ? installedIn(client)
      : Effect.scoped(
          Layer.build(connect(datname)).pipe(
            Effect.flatMap((other) => installedIn(Context.get(other, PgClient.PgClient))),
          ),
        )
    ).pipe(Effect.map((rows) => rows.map((row) => `${row.extname} (${datname})`))),
  );
  if (installed.flat().length > 0)
    return yield* errorFor(
      "bootstrap",
      `Extensions ${installed.flat().join(", ")} are installed but their libraries are excluded by [local.services.database] exclude_preload_libraries; remove them from that list or drop the extensions`,
      "preload-excluded",
    );
});

const health = Effect.fn("Database.health")(function* (
  endpoint: HealthEndpoint,
  config: DatabaseConfig,
  reconcile: Effect.Effect<void, ServiceError>,
  context: {
    readonly fs: FileSystem.FileSystem;
    readonly instanceRoot: string;
    readonly version: string;
    readonly runtime: DatabaseRuntime;
    readonly markInitialized?: Effect.Effect<void, ServiceError>;
    /** Libraries the exclusion removed from this build's preload list. */
    readonly removedPreload: ReadonlyArray<string>;
    /** Set once this launch passes the installed-extension guard, so re-probes skip it. */
    readonly preloadGuardPassed: Ref.Ref<boolean>;
  },
) {
  const probe = Effect.scoped(
    Effect.gen(function* () {
      const layer = yield* Layer.build(
        PgClient.layer({
          host: endpoint.host,
          port: endpoint.port,
          database: "postgres",
          username: "supabase_admin",
          password: config.databasePassword,
          connectTimeout: "2 seconds",
          idleTimeout: "10 seconds",
        }),
      );
      const client = Context.get(layer, PgClient.PgClient);
      yield* client.unsafe("SELECT 1");
    }),
  );
  const retryProbe = withAttemptCount(probe, (counted) =>
    counted.pipe(Effect.retry(Schedule.spaced("250 millis"))),
  );
  return yield* reconcile.pipe(
    Effect.andThen(retryProbe),
    Effect.andThen(
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* Layer.build(
            PgClient.layer({
              host: endpoint.host,
              port: endpoint.port,
              database: "postgres",
              username: "supabase_admin",
              password: config.databasePassword,
              connectTimeout: "2 seconds",
              idleTimeout: "10 seconds",
            }),
          );
          const client = Context.get(layer, PgClient.PgClient);
          const guarded = context.removedPreload.flatMap(
            (library) => PRELOAD_LIBRARY_EXTENSIONS[library] ?? [library],
          );
          if (guarded.length > 0 && !(yield* Ref.get(context.preloadGuardPassed))) {
            yield* preloadGuard(client, guarded, (database) =>
              PgClient.layer({
                host: endpoint.host,
                port: endpoint.port,
                database,
                username: "supabase_admin",
                password: config.databasePassword,
                connectTimeout: "2 seconds",
                idleTimeout: "10 seconds",
              }),
            );
            yield* Ref.set(context.preloadGuardPassed, true);
          }
          const session = makeDatabaseSessionFromSqlClient(client);
          const openInternal = Effect.gen(function* () {
            const internalLayer = yield* Layer.build(
              PgClient.layer({
                host: endpoint.host,
                port: endpoint.port,
                database: "_supabase",
                username: "supabase_admin",
                password: config.databasePassword,
                connectTimeout: "2 seconds",
                idleTimeout: "10 seconds",
              }),
            );
            return makeDatabaseSessionFromSqlClient(Context.get(internalLayer, PgClient.PgClient));
          }).pipe(
            Effect.mapError(
              (cause) =>
                new DatabaseBootstrapError({
                  message: "Unable to connect to the internal database",
                  cause,
                }),
            ),
          );
          yield* ensureInternalDatabase(session, openInternal).pipe(
            Effect.mapError((cause) => errorFor("bootstrap", cause)),
          );
          yield* runDatabaseBootstrap(session, {
            databasePassword: config.databasePassword,
            jwtSecret: config.jwtSecret,
            jwtExpiry: config.jwtExpiry,
          }).pipe(Effect.mapError((cause) => errorFor("bootstrap", cause)));
          const readyMarker = yield* Schema.encodeEffect(
            Schema.fromJsonString(DatabaseReadyMarker),
          )({
            runtime: context.runtime,
            profile: "supabase",
          }).pipe(Effect.mapError((cause) => errorFor("bootstrap", cause)));
          const stage = yield* context.fs.makeTempDirectoryScoped({
            directory: context.instanceRoot,
            prefix: ".ready-",
          });
          yield* context.fs.writeFileString(`${stage}/marker`, readyMarker, { mode: 0o600 });
          if (context.markInitialized !== undefined) yield* context.markInitialized;
          yield* context.fs.rename(
            `${stage}/marker`,
            `${context.instanceRoot}/${databaseReadyMarkerFile}`,
          );
        }),
      ),
    ),
    Effect.timeoutOrElse({
      duration: config.healthTimeoutMs ?? 60_000,
      orElse: () =>
        Effect.fail(errorFor("health", "Database readiness timed out", "health-timeout")),
    }),
    Effect.mapError((cause) => errorFor("health", cause)),
  );
});

const publishLogs = publishProcessLogs;

const nativePortAttempts = 3;
/** PostgreSQL's report that its loopback port was taken between reservation and bind. */
const nativeBindFailure = /could not bind IPv4 address|address already in use/iu;

const runtimeFromContainer = (process: ContainerProcess, discard: boolean): RuntimeSession =>
  runtimeSessionFromContainer(process, describePostgresExit, { discard });

const hostCaBundles = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

/**
 * Forwards the host's SSL_CERT_FILE and SSL_CERT_DIR, defaulting SSL_CERT_FILE to its first CA
 * bundle present, because the bundled OpenSSL behind http and pg_net defaults to a trust store under
 * /nix on macOS. Exported values are resolved here because PostgreSQL runs from its data directory.
 */
const nativeTrustStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env: Record<string, string> = {};
  for (const name of ["SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    const value = yield* Config.option(Config.NonEmptyString(name)).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    // OpenSSL splits SSL_CERT_DIR on ":" on macOS and Linux, the native targets, and skips blanks.
    if (Option.isSome(value))
      env[name] =
        name === "SSL_CERT_DIR"
          ? value.value
              .split(":")
              .map((entry) => (entry === "" ? entry : path.resolve(entry)))
              .join(":")
          : path.resolve(value.value);
  }
  if (env.SSL_CERT_FILE !== undefined) return env;
  for (const bundle of hostCaBundles)
    if (yield* fs.exists(bundle).pipe(Effect.orElseSucceed(() => false)))
      return { ...env, SSL_CERT_FILE: bundle };
  return env;
});

/* Background workers skip session_preload_libraries, so supautils must be shared-preloaded. */
const sharedPreload = Effect.fn("Database.sharedPreload")(function* (
  artifact: PreparedNativeArtifact,
  spec: NativeProcessSpec & { readonly args: ReadonlyArray<string> },
  dataPath: string,
  settings: ReadonlyArray<string>,
  identity: NativeProcessIdentity,
  config: DatabaseConfig,
  withSupautils: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const initialized = yield* fs.exists(`${dataPath}/PG_VERSION`);
  const probeSetting = Effect.fn("Database.probeSetting")(function* (setting: string) {
    const probe = yield* spawnNativeProcess(
      {
        ...spec,
        executable: `${artifact.root}/bin/postgres`,
        args: [
          ...(initialized
            ? spec.args
            : [
                "-D",
                dataPath,
                "-c",
                `config_file=${artifact.root}/share/supabase-cli/config/postgresql.conf.template`,
                ...settings,
              ]),
          "-C",
          setting,
        ],
      },
      defaultNativeProcessLauncher(),
      identity,
    );
    const [stdout, stderr, code] = yield* Effect.all(
      [
        probe.stdout.pipe(Stream.decodeText, Stream.mkString),
        probe.stderr.pipe(
          Stream.decodeText,
          Stream.runFold(
            () => "",
            (text, chunk) => (text + chunk).slice(-4096),
          ),
        ),
        probe.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    yield* Effect.annotateCurrentSpan("process.exit_code", Number(code));
    if (code !== 0)
      return yield* errorFor(
        "exit",
        `${describePostgresExit(Number(code))}: ${stderr.trim() || stdout.trim() || "PostgreSQL configuration probe failed"}`,
      );
    return stdout;
  }, Effect.scoped);
  return planPreloadFor(
    {
      shared: yield* probeSetting("shared_preload_libraries"),
      session: rewritesPreload(config) ? yield* probeSetting("session_preload_libraries") : "",
    },
    config,
    withSupautils ? ["supautils"] : [],
  );
});

const nativeProcess = (
  artifact: PreparedNativeArtifact,
  config: DatabaseConfig,
  paths: {
    readonly dataPath: string;
    readonly socketPath: string;
    /** Names both the loopback TCP listener and the socket file (`.s.PGSQL.<port>`). */
    readonly port: number;
    readonly hbaPath: string;
    readonly rootKeyPath: string;
    readonly configPath: string | undefined;
  },
  /** Frees the port's placeholder listener right before PostgreSQL binds it. */
  releasePort: Effect.Effect<void>,
  settings: ReadonlyArray<string>,
  scope: Scope.Closeable,
  stackId: string,
  instanceId: string,
  spawner: ChildProcessSpawnerService["Service"],
  user: PasswdEntry | undefined,
  environment: Environment.NativeEnvironment,
  trustStore: Readonly<Record<string, string>>,
  fs: FileSystem.FileSystem,
): Effect.Effect<
  { readonly process: NativeProcess; readonly removedPreload: ReadonlyArray<string> },
  ServiceError
> => {
  const identity = { stackId, workloadId: instanceId };
  const spec = {
    executable: artifact.executable,
    artifactLockPath: artifact.lockPath,
    ...(user === undefined ? {} : { uid: user.uid, gid: user.gid, cwd: "/" }),
    args: [
      "-D",
      paths.dataPath,
      "-p",
      String(paths.port),
      "-c",
      "listen_addresses=127.0.0.1",
      "-c",
      `unix_socket_directories=${paths.socketPath}`,
      "-c",
      `hba_file=${paths.hbaPath}`,
      ...(paths.configPath === undefined
        ? []
        : ["-c", "cron.use_background_workers=on", "-c", `config_file=${paths.configPath}`]),
      ...settings,
    ],
    env: {
      ...trustStore,
      PGDATA: paths.dataPath,
      PGSODIUM_KEY_FILE: paths.rootKeyPath,
      POSTGRES_USER: "supabase_admin",
      POSTGRES_DB: "postgres",
      POSTGRES_PASSWORD: Redacted.value(config.databasePassword),
    },
    environment,
    gracefulStopSignal: "SIGINT",
    gracefulStopTimeout: "15 seconds",
  } satisfies NativeProcessSpec;
  return Effect.gen(function* () {
    // Shadows keep the data directory's lists unless the config rewrites them.
    const preload =
      paths.configPath === undefined && !rewritesPreload(config)
        ? { args: [], removed: [] }
        : yield* sharedPreload(
            artifact,
            spec,
            paths.dataPath,
            settings,
            identity,
            config,
            paths.configPath !== undefined,
          ).pipe(
            Effect.timeoutOrElse({
              duration: config.healthTimeoutMs ?? 60_000,
              orElse: () =>
                Effect.fail(
                  errorFor("launch", "PostgreSQL configuration probe timed out", "timeout"),
                ),
            }),
          );
    yield* releasePort;
    const process = yield* spawnNativeProcess(
      { ...spec, args: [...spec.args, ...preload.args] },
      defaultNativeProcessLauncher(),
      identity,
    );
    return { process, removedPreload: preload.removed };
  }).pipe(
    Scope.provide(scope),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.mapError((cause) => errorFor("launch", cause)),
  );
};

/** Creates a database component backed by one native or container PostgreSQL session. */
export const makeDatabase = (
  options: DatabaseOptions,
): Effect.Effect<
  DatabaseComponent,
  DatabaseError,
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | Digest.Digest
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | Scope.Scope
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const client = yield* HttpClient.HttpClient;
    const logs = yield* PubSub.sliding<LaunchOutput>(256);
    const endpoint = yield* Ref.make<BackendEndpoint | undefined>(undefined);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(String(options.stackId)))
      return yield* databaseError("identity", "Invalid stack id");
    // Ownership is by location: instanceRoot is owned simply by being under options.root, with no
    // separate marker to establish or verify. Still created eagerly here, since the storage
    // marker write below assumes the directory exists rather than creating it itself.
    const instanceRoot = path.join(options.root, options.instanceId);
    yield* fs
      .makeDirectory(instanceRoot, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => databaseError("root", cause)));
    const container: ContainerRuntime | undefined =
      options.engineTarget === undefined
        ? undefined
        : yield* makeContainerRuntime({
            target: options.engineTarget,
            root: options.root,
            imageMirrors: slimImageMirrors,
            ...(options.hostGateway === undefined ? {} : { hostGateway: options.hostGateway }),
            // PostgreSQL's outbound HTTP falls back across address families.
            awaitHostGateway: false,
          });
    const storage: DockerDatabaseStorage | undefined =
      options.engineTarget === undefined
        ? undefined
        : yield* makeDockerDatabaseStorage({
            runtime: options.runtime,
            target: options.engineTarget,
            stackId: String(options.stackId),
            instanceId: options.instanceId,
            ...(options.project === undefined ? {} : { project: options.project }),
            instanceRoot,
            root: options.root,
            cacheRoot: options.cacheRoot,
            fs,
            path,
            crypto,
            digest,
            container,
            spawner,
            ...(options.helpers === undefined ? {} : { helpers: options.helpers }),
          }).pipe(Effect.mapError((cause) => databaseError("storage", cause)));

    const snapshots = (pin: ArtifactPin) =>
      makeDatabaseSnapshots({
        instanceRoot,
        cacheRoot: options.cacheRoot,
        runtime: options.runtime,
        pin,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) => errorFor("snapshot", cause)),
      );

    const dataCommand = Effect.fn("Database.containerFiles")(
      function* (pin: ArtifactPin, args: ReadonlyArray<string>) {
        if (container === undefined) return "";
        const artifact = yield* resolveArtifact({ service: "database", pin });
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* container.launchCommand({
              image: artifact.image,
              stackId: String(options.stackId),
              instanceId: options.instanceId,
              service: "database",
              project: options.project,
              entrypoint: "/usr/bin/busybox",
              args,
              env: {},
              mounts: [
                storage === undefined
                  ? { source: instanceRoot, target: containerInstancePath, readOnly: false }
                  : yield* storage.mount(pin).pipe(
                      Effect.map((mount) => ({ ...mount, target: "/var/lib/postgresql/data" })),
                      Effect.mapError((cause) => errorFor("data", cause)),
                    ),
              ],
            });
            return yield* Effect.acquireUseRelease(
              Effect.succeed(child),
              (child) =>
                Effect.gen(function* () {
                  const [, stdout, stderr, code] = yield* Effect.all(
                    [
                      Stream.empty.pipe(Stream.run(child.stdin)),
                      child.stdout.pipe(
                        Stream.decodeText,
                        Stream.runFold(
                          () => "",
                          (text, chunk) => (text + chunk).slice(-65536),
                        ),
                      ),
                      child.stderr.pipe(
                        Stream.decodeText,
                        Stream.runFold(
                          () => "",
                          (text, chunk) => (text + chunk).slice(-4096),
                        ),
                      ),
                      child.exitCode,
                    ],
                    { concurrency: "unbounded" },
                  );
                  if (code !== 0)
                    return yield* errorFor(
                      "data",
                      stderr.trim() || "Container filesystem operation failed",
                    );
                  return stdout;
                }),
              (child) => child.stop.pipe(Effect.andThen(child.remove)),
            );
          }),
        );
      },
      Effect.mapError((cause) => errorFor("data", cause)),
    );

    const prepareArtifact = Effect.fn("Database.prepareArtifact")((
      input: PinnedDatabaseConfig,
    ): Effect.Effect<void, ServiceError> => {
      const { pin } = input;
      if (!Number.isInteger(input.jwtExpiry) || input.jwtExpiry <= 0)
        return Effect.fail(
          new ServiceError({
            operation: "prepare",
            message: "jwtExpiry must be a positive integer",
          }),
        );
      const forbidden = new Set([
        "listen_addresses",
        "unix_socket_directories",
        "data_directory",
        "config_file",
        "hba_file",
        "external_pid_file",
        "port",
      ]);
      if (Object.keys(input.settings ?? {}).some((key) => forbidden.has(key.toLowerCase())))
        return Effect.fail(
          new ServiceError({
            operation: "prepare",
            message: "Database settings override managed isolation",
          }),
        );
      if (options.runtime === "native")
        // Ahead-of-time warm-up only: downloads and publishes the generation but pins nothing.
        // `launch` resolves (or prepares) and pins its own copy right before it spawns.
        return prepareNativeArtifact({ service: "database", pin }, options.cacheRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(SecureRandom.SecureRandom, crypto),
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.asVoid,
          Effect.mapError((cause) => errorFor("prepare", cause)),
        );
      const selectedContainer = container;
      if (selectedContainer === undefined)
        return Effect.fail(
          new ServiceError({ operation: "prepare", message: "Container runtime is unavailable" }),
        );
      return resolveArtifact({ service: "database", pin }).pipe(
        Effect.flatMap((artifact) => selectedContainer.prepare(artifact.image)),
        Effect.mapError((cause) => errorFor("prepare", cause)),
      );
    });

    /**
     * Fails when the instance's initialized data cannot serve `requested`. Prepare runs outside the
     * lifecycle gate, so the gated launch checks again before touching the data. A Docker volume is
     * invisible to the host, so Docker data without a readiness marker is checked by its storage.
     */
    const checkReuse = Effect.fn("Database.checkReuse")(function* (requested: string) {
      const state = yield* readDatabaseDataState(fs, path, instanceRoot, options.runtime);
      if (DatabaseDataState.$is("RuntimeMismatch")(state)) {
        yield* Effect.annotateCurrentSpan({ "database.reuse.outcome": "runtime_mismatch" });
        return yield* errorFor(
          "prepare",
          `Initialized database data is for the ${state.recorded} runtime, but the ${options.runtime} runtime was requested; ${recreateStackAdvice(String(options.stackId))}`,
        );
      }
      if (DatabaseDataState.$is("Fresh")(state)) {
        yield* Effect.annotateCurrentSpan({ "database.reuse.outcome": "fresh" });
        return;
      }
      const recorded = yield* readDatabaseIdentity(fs, path, instanceRoot);
      const mismatch = databaseIdentityMismatch(String(options.stackId), recorded, requested);
      yield* Effect.annotateCurrentSpan({
        "database.reuse.outcome": mismatch === undefined ? "reusable" : "mismatch",
        "database.reuse.recorded_build": recorded?.build ?? "none",
        "database.reuse.requested_build": requested,
      });
      if (mismatch !== undefined) return yield* errorFor("prepare", mismatch);
    });

    const prepare = Effect.fn("Database.prepare")(
      function* (input: PinnedDatabaseConfig) {
        yield* checkReuse(input.pin.upstreamVersion);
        yield* prepareArtifact(input);
      },
      Effect.mapError((cause) => errorFor("prepare", cause)),
    );

    const openDatabaseContainer = Effect.fn("Database.openContainer")(function* (
      context: ServiceInstanceContext<PinnedDatabaseConfig>,
    ) {
      const config = {
        ...context.config,
        rootKey: context.config.rootKey ?? Redacted.make(DEFAULT_POSTGRES_ROOT_KEY),
      };
      const dataPath = path.join(instanceRoot, "data");
      const dataMount =
        storage === undefined
          ? yield* fs.makeDirectory(dataPath, { recursive: true, mode: 0o700 }).pipe(
              Effect.mapError((cause) => errorFor("launch", cause)),
              Effect.as({
                source: dataPath,
                target: "/var/lib/postgresql/data",
                readOnly: false,
              }),
            )
          : yield* storage
              .mount(config.pin)
              .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
      const rootKeyPath = path.join(instanceRoot, "pgsodium_root.key");
      yield* fs
        .writeFileString(rootKeyPath, Redacted.value(config.rootKey), {
          mode: options.runtime === "native" ? 0o600 : 0o644,
        })
        .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
      const settings = postgresArguments(config);
      const selectedContainer = container;
      if (selectedContainer === undefined)
        return yield* errorFor("launch", "Container runtime is unavailable");
      const image = yield* resolveArtifact({
        service: "database",
        pin: config.pin,
      }).pipe(Effect.mapError((cause) => errorFor("launch", cause)));
      if (
        storage === undefined ||
        (yield* storage.needsDataChown.pipe(Effect.mapError((cause) => errorFor("launch", cause))))
      ) {
        yield* dataCommand(config.pin, ["chown", "100:101", "/var/lib/postgresql/data"]);
      }
      // The image's config, any ALTER SYSTEM value in the data directory and the caller's settings,
      // as the server reads them. Values travel as arguments, never through the shell script.
      const probed = rewritesPreload(config)
        ? (yield* dataCommand(config.pin, [
            "su",
            "-s",
            "/usr/bin/sh",
            "-c",
            '"$0" "$@" -C shared_preload_libraries && "$0" "$@" -C session_preload_libraries',
            // Without `--`, busybox su would parse the postgres arguments as its own options.
            "--",
            "postgres",
            "/opt/postgres/bin/postgres",
            "-D",
            "/etc/postgresql",
            "-c",
            `data_directory=${
              storage === undefined ? `${containerInstancePath}/data` : "/var/lib/postgresql/data"
            }`,
            ...settings,
          ])).split("\n")
        : undefined;
      const preload =
        probed === undefined
          ? { args: [], removed: [] }
          : planPreloadFor({ shared: probed[0] ?? "", session: probed[1] ?? "" }, config, []);
      const launched = selectedContainer
        .launch({
          image: image.image,
          stackId: String(options.stackId),
          instanceId: options.instanceId,
          service: "database",
          project: options.project,
          env: {
            PGDATA: "/var/lib/postgresql/data",
            PGSODIUM_KEY_FILE: "/etc/postgresql-custom/pgsodium_root.key",
            POSTGRES_USER: "supabase_admin",
            POSTGRES_DB: "postgres",
            POSTGRES_PASSWORD: Redacted.value(config.databasePassword),
          },
          args: ["-p", "5432", "-c", "listen_addresses=*", ...settings, ...preload.args],
          mounts: [
            dataMount,
            {
              source: rootKeyPath,
              target: "/etc/postgresql-custom/pgsodium_root.key",
              readOnly: true,
            },
          ],
          ports: [5432],
          ...(config.container === undefined ? {} : { resources: config.container }),
          // SIGTERM is PostgreSQL's smart shutdown, which waits for every client to disconnect.
          stopSignal: "SIGINT",
          ...(config.stopGraceSeconds === undefined
            ? {}
            : { stopGraceSeconds: config.stopGraceSeconds }),
        })
        .pipe(
          Effect.catchTag("ContainerLaunchError", ({ failure, process }) =>
            Effect.fail(
              new ServiceLaunchError({
                failure: errorFor("launch", failure),
                runtime: runtimeFromContainer(process, false),
              }),
            ),
          ),
          Effect.mapError((cause) =>
            cause instanceof ServiceLaunchError ? cause : errorFor("launch", cause),
          ),
        );
      return {
        launched: yield* launched.pipe(Scope.provide(context.scope)),
        removedPreload: preload.removed,
      };
    });

    const launch = Effect.fn("Database.launch")(
      (
        context: ServiceLaunchContext<PinnedDatabaseConfig>,
      ): Effect.Effect<RuntimeSession, ServiceError | ServiceLaunchError> =>
        Effect.gen(function* () {
          const publish = yield* (yield* launchOutputPublisher(logs, context.launchId)).part;
          const postgresUser = yield* resolveNativePostgresUser(options.runtime).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          );
          if (postgresUser._tag === "Unavailable")
            return yield* errorFor("launch", `${postgresUser.message}. ${postgresUser.suggestion}`);
          const stepDownUser = postgresUser._tag === "StepDown" ? postgresUser.user : undefined;
          const asRoot = <A, E>(
            effect: Effect.Effect<
              A,
              E,
              FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
            >,
          ) =>
            effect.pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.mapError((cause) => errorFor("launch", cause)),
            );
          const config = {
            ...context.config,
            rootKey: context.config.rootKey ?? Redacted.make(DEFAULT_POSTGRES_ROOT_KEY),
          };
          yield* checkReuse(config.pin.upstreamVersion).pipe(
            Effect.mapError((cause) => errorFor("launch", cause)),
          );
          if (storage !== undefined)
            yield* storage
              .prepare(config.pin)
              .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
          const settings = postgresArguments(config);
          if (options.runtime === "native") {
            if (postgresUser._tag === "StepDown") yield* Effect.logInfo(postgresUser.message);
            const nativeRoot =
              stepDownUser === undefined
                ? instanceRoot
                : yield* asRoot(openNativePostgresInstance(stepDownUser, instanceRoot));
            // A dedicated subdirectory, never the owned root itself, so a step-down chown of it
            // never touches `nativeRoot`'s own root-only ownership that the next launch verifies.
            const environment = yield* Environment.confine(
              fs,
              path,
              path.join(nativeRoot, "home"),
            ).pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            const dataPath = path.join(nativeRoot, "data");
            yield* fs
              .makeDirectory(dataPath, { recursive: true, mode: 0o700 })
              .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            const initializing = !(yield* fs
              .exists(path.join(dataPath, "PG_VERSION"))
              .pipe(Effect.mapError((cause) => errorFor("launch", cause))));
            if (initializing)
              yield* recordDatabaseIdentity(
                fs,
                path,
                instanceRoot,
                databaseIdentity(config.pin.upstreamVersion),
              ).pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            const rootKeyPath = path.join(nativeRoot, "pgsodium_root.key");
            yield* fs
              .writeFileString(rootKeyPath, Redacted.value(config.rootKey), { mode: 0o600 })
              .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            // PostgreSQL limits Unix socket paths to 103 bytes, so this directory nests under the
            // short per-uid native runtime root (acquired and validated below) rather than under
            // instanceRoot. Ownership by location there keeps a foreign uid from ever creating or
            // replacing it, and its derived name lets recovery find a leftover without a journal.
            const runtimeRoot = yield* asRoot(acquireNativeRuntimeRoot());
            const socketPath = yield* nativeSocketDirectoryPath(
              digest,
              path,
              runtimeRoot,
              options.root,
              options.instanceId,
            ).pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            // A directory already at the derived name is a previous run's leftover.
            yield* Effect.acquireRelease(
              fs
                .remove(socketPath, { recursive: true, force: true })
                .pipe(Effect.andThen(fs.makeDirectory(socketPath, { mode: 0o700 }))),
              () =>
                fs
                  .remove(socketPath, { recursive: true, force: true })
                  .pipe(Effect.catch((cause) => Effect.logError(cause))),
            ).pipe(
              Scope.provide(context.scope),
              Effect.mapError((cause) => errorFor("launch", cause)),
            );
            const hbaPath = path.join(socketPath, "pg_hba.conf");
            yield* fs
              .writeFileString(hbaPath, NATIVE_HBA_RULES, { mode: 0o600 })
              .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            /* Shadows keep pg_cron's default TCP mode, whose jobs reach the loopback listener but
               fail its password check; its background workers need no connection. */
            const configPath =
              config.stopGraceSeconds === 0 ? undefined : path.join(socketPath, "postgresql.conf");
            if (configPath !== undefined) {
              const original = path
                .resolve(dataPath, "postgresql.conf")
                .replaceAll("\\", "\\\\")
                .replaceAll("'", "''");
              /* A wrapper default stays beneath postgresql.conf, ALTER SYSTEM, and caller settings. */
              yield* fs
                .writeFileString(
                  configPath,
                  `max_worker_processes = 17\ninclude = '${original}'\n`,
                  { mode: 0o600 },
                )
                .pipe(Effect.mapError((cause) => errorFor("launch", cause)));
            }
            // `context.scope` finalizes its direct children in parallel (it is forked "parallel"
            // in Service.ts), so registering the pin there directly would race its release
            // against the native process's own cleanup. A "sequential" child scope finalizes
            // LIFO instead: the pin is registered on it first, and the native process below is
            // also scoped to it (not to `context.scope`), so closing it always runs the
            // process's cleanup before releasing the pin.
            const launchScope = yield* Scope.fork(context.scope, "sequential");
            const artifact = yield* useNativeArtifact(
              { service: "database", pin: config.pin },
              options.cacheRoot,
            ).pipe(
              Scope.provide(launchScope),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.provideService(Digest.Digest, digest),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.mapError((cause) => errorFor("launch", cause)),
            );
            if (stepDownUser !== undefined)
              yield* asRoot(
                handOverNativePostgresFiles(stepDownUser, {
                  dataPath,
                  rootKeyPath,
                  socketPath,
                  hbaPath,
                  runtimeRoot,
                  bundleRoot: artifact.root,
                  executable: artifact.executable,
                  environmentHome: environment.values.HOME,
                }),
              );
            // The SQL endpoint's relay forwards to this loopback port. Each attempt's claim lives
            // as long as its process, and the placeholder listener holds the port until
            // PostgreSQL binds it; another process taking it in that window fails the bind, so
            // the next attempt advances past it.
            const portKey = `${options.instanceId}:${context.id}:postgres`;
            const nativeTrust = yield* nativeTrustStore.pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            );
            const startPostgres = Effect.fn("Database.startNative")(function* (
              excluded: ReadonlySet<number>,
            ) {
              const attemptScope = yield* Scope.fork(launchScope, "sequential");
              const claimScope = yield* Scope.fork(attemptScope, "sequential");
              const portScope = yield* Scope.fork(attemptScope, "sequential");
              const reservation = yield* reserveNativePort(portKey, {
                excluded,
                claim: (port) => options.claimNativePort(portKey, port),
                claimScope,
              }).pipe(
                Scope.provide(portScope),
                Effect.mapError((cause) => errorFor("launch", cause)),
              );
              const { process: native, removedPreload } = yield* nativeProcess(
                artifact,
                config,
                { dataPath, socketPath, port: reservation.port, hbaPath, rootKeyPath, configPath },
                Scope.close(portScope, Exit.void),
                settings,
                attemptScope,
                String(options.stackId),
                options.instanceId,
                spawner,
                stepDownUser,
                environment,
                nativeTrust,
                fs,
              );
              const stderrTail = yield* Ref.make("");
              const stderrDrained = yield* publishLogs(native, publish, context.scope, stderrTail);
              return {
                native,
                removedPreload,
                port: reservation.port,
                scope: attemptScope,
                stderrTail,
                stderrDrained,
              };
            });
            // PostgreSQL creates its socket file once the TCP listener is bound, so an exit
            // before it appears with a bind error means the port was lost.
            const lostPort = Effect.fn("Database.lostPort")(function* (
              attempt: Effect.Success<ReturnType<typeof startPostgres>>,
            ) {
              const exitedFirst = yield* Effect.race(
                Effect.exit(attempt.native.exitCode).pipe(Effect.as(true)),
                fs.exists(path.join(socketPath, `.s.PGSQL.${attempt.port}`)).pipe(
                  Effect.repeat({
                    schedule: Schedule.spaced("25 millis"),
                    until: (found) => found,
                  }),
                  Effect.as(false),
                  Effect.orElseSucceed(() => false),
                ),
              ).pipe(
                Effect.timeoutOrElse({
                  duration: "10 seconds",
                  orElse: () => Effect.succeed(false),
                }),
              );
              if (!exitedFirst) return false;
              yield* Fiber.await(attempt.stderrDrained).pipe(Effect.timeoutOption("1 second"));
              return nativeBindFailure.test(yield* Ref.get(attempt.stderrTail));
            });
            let excluded: ReadonlySet<number> = new Set();
            let started = yield* startPostgres(excluded);
            for (
              let attempt = 1;
              attempt < nativePortAttempts && (yield* lostPort(started));
              attempt++
            ) {
              excluded = new Set([...excluded, started.port]);
              yield* Scope.close(started.scope, Exit.void);
              started = yield* startPostgres(excluded);
            }
            const { native: process, removedPreload, port, stderrTail, stderrDrained } = started;
            // Health logs in over the socket, where only supabase_admin is trusted; everything else
            // reaches the database through the password-protected loopback endpoint.
            const loopback: BackendEndpoint = { kind: "tcp", host: "127.0.0.1", port };
            yield* Ref.set(endpoint, loopback);
            const setup = health({ host: socketPath, port }, config, Effect.void, {
              fs,
              instanceRoot,
              version: config.pin.upstreamVersion,
              runtime: options.runtime,
              removedPreload,
              preloadGuardPassed: yield* Ref.make(false),
              markInitialized:
                storage === undefined
                  ? undefined
                  : storage
                      .markInitialized(config.pin)
                      .pipe(Effect.mapError((cause) => errorFor("health", cause))),
            });
            return {
              health: setup,
              probe: setup,
              exit: processExit(process.exitCode, describePostgresExit, {
                tail: stderrTail,
                drained: stderrDrained,
              }),
              stop: process.kill.pipe(Effect.mapError((cause) => errorFor("stop", cause))),
              remove: fs.remove(socketPath, { recursive: true, force: true }).pipe(
                Effect.mapError((cause) => errorFor("remove", cause)),
                Effect.tap(() => Ref.set(endpoint, undefined)),
              ),
            } satisfies RuntimeSession;
          }
          const { launched, removedPreload } = yield* openDatabaseContainer(context);
          const port = launched.ports[5432];
          if (port === undefined)
            return yield* errorFor("launch", "Container did not publish PostgreSQL");
          const selectedEndpoint: BackendEndpoint = { kind: "tcp", host: "127.0.0.1", port };
          yield* Ref.set(endpoint, selectedEndpoint);
          yield* publishLogs(launched, publish, context.scope);
          const session = runtimeFromContainer(launched, config.stopGraceSeconds === 0);
          const engineTarget = options.engineTarget;
          if (engineTarget === undefined)
            return yield* errorFor("launch", "Container runtime is unavailable");
          const setup = health(
            selectedEndpoint,
            config,
            reconcileContainerPassword(engineTarget, launched.id, config.databasePassword, spawner),
            {
              fs,
              instanceRoot,
              version: config.pin.upstreamVersion,
              runtime: options.runtime,
              removedPreload,
              preloadGuardPassed: yield* Ref.make(false),
              markInitialized:
                storage === undefined
                  ? undefined
                  : storage
                      .markInitialized(config.pin)
                      .pipe(Effect.mapError((cause) => errorFor("health", cause))),
            },
          );
          return {
            ...session,
            health: setup,
            probe: setup,
            remove: session.remove.pipe(Effect.tap(() => Ref.set(endpoint, undefined))),
          } satisfies RuntimeSession;
        }),
    );

    // Removed before the registration that lets recovery recompute its name, so a failure here
    // leaves the instance registered to retry.
    const removeSocketDirectory =
      options.runtime === "native"
        ? removeNativeSocketDirectory(options.root, options.instanceId).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(Digest.Digest, digest),
            Effect.mapError((cause) => errorFor("destroy", cause)),
          )
        : Effect.void;

    const definition: ServiceDefinition<PinnedDatabaseConfig> = {
      prepare,
      launch,
      removeData: (context) =>
        destroyOwnedRoot(
          fs,
          path,
          instanceRoot,
          options.root,
          removeSocketDirectory.pipe(
            Effect.andThen(
              storage === undefined
                ? Effect.void
                : storage
                    .destroyData(context.config.pin)
                    .pipe(Effect.mapError((cause) => errorFor("destroy", cause))),
            ),
          ),
          errorFor,
        ),
    };
    const resetData = Effect.fn("Database.resetData")((
      context: ServiceInstanceContext<PinnedDatabaseConfig>,
    ) => {
      const clear: Effect.Effect<void, ServiceError | DockerDatabaseStorageError> =
        storage === undefined
          ? destroyOwnedRoot(fs, path, instanceRoot, options.root, Effect.void, errorFor, [
              instanceSnapshotsDirectory,
              schemaWritersFile,
              ...schemaWriterLockFiles,
            ]).pipe(
              // Forgotten last, so a crash leaves the record at least as new as the data.
              Effect.andThen(
                removeSchemaWriters(fs, path, instanceRoot).pipe(
                  Effect.mapError((cause) => errorFor("reset", cause)),
                ),
              ),
            )
          : storage.removeData(context.config.pin);
      // An admitted writer's raised record must not be forgotten while it still migrates.
      return withSchemaWriterLeases(path, instanceRoot, clear).pipe(
        Effect.mapError((cause) => errorFor("reset", cause)),
      );
    });
    return {
      definition,
      resetData,
      saveSnapshot: (context, key, scope) =>
        storage === undefined
          ? Effect.flatMap(snapshots(context.config.pin), (store) =>
              store.saveSnapshot(key, scope),
            ).pipe(Effect.mapError((cause) => errorFor("snapshot", cause)))
          : storage
              .saveSnapshot(context.config.pin, key, scope)
              .pipe(Effect.mapError((cause) => errorFor("snapshot", cause))),
      restoreSnapshot: (context, key, scope) =>
        storage === undefined
          ? Effect.flatMap(snapshots(context.config.pin), (store) =>
              store.restoreSnapshot(key, scope),
            ).pipe(Effect.mapError((cause) => errorFor("snapshot", cause)))
          : storage
              .restoreSnapshot(context.config.pin, key, scope)
              .pipe(Effect.mapError((cause) => errorFor("snapshot", cause))),
      endpoint: Ref.get(endpoint).pipe(
        Effect.filterOrFail(
          (value) => value !== undefined,
          () => databaseError("endpoint", "Database is not running"),
        ),
      ),
      logs: PubSub.subscribe(logs),
    } satisfies DatabaseComponent;
  });
