import * as Platform from "../../../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stdio,
  Stream,
  Redacted,
} from "effect";

import { stripAnsi } from "../../../../../../tests/helpers/ansi.ts";
import { assertPermissionDrift } from "../../../../../../tests/helpers/permission-drift.ts";
import {
  provideEnv,
  realDbConfigResolver,
  serveLinkedDatabase,
  stubManagementApi,
  type StubbedRequest,
} from "../../../../../../tests/helpers/permission-real-layers.ts";
import { unusedGateway } from "../../../../../../tests/helpers/unused-stack.ts";
import {
  legacyStateAccesses,
  recordingFileSystem,
  seedLegacyStateDecoys,
} from "../../../../../../tests/helpers/legacy-state-guard.ts";
import {
  alwaysReadyHttpClientLayer,
  defaultLocalResetRoute,
  localResetCreateArgs,
  localResetRemovedContainers,
  mockContainerCliSpawner,
} from "../../../../../../tests/helpers/local-reset.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
} from "../../../../../../tests/helpers/mocks.ts";
import { configValuesLayer } from "../../../../../../tests/helpers/config-values-layer.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  mockCommandSettings,
  mockLocalDockerEngineUnavailableLayer,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  shadowCacheDisabledLayer,
  useTempWorkdir,
  withConfigEnv,
  withEmptyConfigEnv,
} from "../../../../../../tests/helpers/command-mocks.ts";
import { CliArgs } from "../../../../../shared/cli/cli-args.service.ts";
import type { OutputFormat } from "../../../../../shared/output/types.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  ExperimentalFlag,
  NetworkIdFlag,
  YesFlag,
} from "../../../../../command-internal/global-flags.ts";
import { CommandPlatformApi } from "../../../../../auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../../../../../auth/command-platform-api-factory.service.ts";
import { dockerRunLayer } from "../../../../../command-internal/docker-run.layer.ts";
import { stackBackendLayer } from "../../../../../command-internal/stack-backend.ts";
import { StackApi } from "../../../../../command-internal/stack-api.ts";
import { StackError, type DatabaseInstance, type Stack } from "@supabase/stack/effect";
import { DbConfigResolver } from "../../../../../command-internal/db-config.service.ts";
import {
  type DbBatchStatement,
  DbConnection,
  type PgConnInput,
} from "../../../../../command-internal/db-connection.service.ts";
import { DbExecError } from "../../../../../command-internal/db-connection.errors.ts";
import {
  PgDeltaEngine,
  PgDeltaEngineError,
  type PgDeltaRemovalSummary,
  type PgDeltaRenderedFile,
} from "../../../shared/pgdelta-engine.service.ts";
import { DeclarativeShadowDbError } from "../../../shared/pgdelta.errors.ts";
import { DeclarativeSeam } from "../../../shared/pgdelta.seam.service.ts";
import {
  DeclarativeDestructiveChangesError,
  DeclarativeNotEnabledError,
} from "../declarative.errors.ts";
import { StdoutClosedError } from "../../../../../shared/output/errors.ts";
import { Output } from "../../../../../shared/output/output.service.ts";
import { commandRuntimeLayer } from "../../../../../shared/runtime/command-runtime.layer.ts";
import { syncDeclaration, type DbSchemaDeclarativeSyncFlags } from "./sync.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../../../command-internal/command-executor.ts";
import { selection } from "../../../../../../tests/helpers/pins.ts";

const dbSchemaDeclarativeSync = (flags: DbSchemaDeclarativeSyncFlags) =>
  CommandExecutor.use((executor) => executor.run(syncDeclaration, flags, Layer.empty)).pipe(
    Effect.provide(commandExecutorLayer),
  );

interface SetupOpts {
  experimental?: boolean;
  args?: ReadonlyArray<string>;
  yes?: boolean;
  stdinIsTty?: boolean;
  format?: OutputFormat;
  diffSql?: string;
  replannedDiffSql?: string;
  /**
   * Fails the first ALTER statement run against the live database. The recovery reset replays
   * the migrations (including the one just written), so later ALTERs succeed.
   */
  applyFails?: boolean;
  /**
   * Makes the recovery reset's `resetLocalDatabase` fail immediately with
   * `ResetLocalDbNotRunningError` (the local `db` container reports as not
   * running) instead of completing a real recreate.
   */
  resetShouldFail?: boolean;
  promptConfirmResponses?: ReadonlyArray<boolean>;
  promptSelectResponses?: ReadonlyArray<string>;
  promptTextResponses?: ReadonlyArray<string>;
  networkId?: string;
  projectId?: Option.Option<string>;
  staleLocalImage?: boolean;
  renderedFiles?: ReadonlyArray<PgDeltaRenderedFile>;
  removals?: PgDeltaRemovalSummary;
  planErrors?: ReadonlyArray<PgDeltaEngineError>;
  stackBackend?: boolean;
  /** With `stackBackend`, no stack is registered for the project. */
  stackMissing?: boolean;
  /** `--stack`; the stack backend fixture only has the default stack. */
  stack?: string;
  /** Runs the real db-config resolver; `workdir` must be a real directory. */
  realLayers?: boolean;
}

const SYNC_STACK_ID = "e".repeat(64);
const unusedSync = Effect.die("unused");
const unusedSyncFn = () => unusedSync;
const STACK_APPLY_PORT = 54329;

function syncStackApi(workdir: string, port: number, registered = true) {
  const database: DatabaseInstance = {
    id: "primary",
    service: "database",
    start: unusedSync,
    ready: unusedSync,
    stop: unusedSync,
    restart: unusedSyncFn,
    destroy: unusedSync,
    prepare: unusedSync,
    credentials: unusedSyncFn,
    saveSnapshot: unusedSyncFn,
    restoreSnapshot: unusedSyncFn,
    resetData: unusedSync,
    readLogs: () => Stream.empty,
    followStatus: Stream.empty,
    status: Effect.succeed({
      id: "primary",
      config: {
        service: "database",
        pin: selection.database,
        config: {
          databasePassword: Redacted.make("postgres"),
          jwtSecret: Redacted.make("secret"),
          jwtExpiry: 3600,
        },
      },
      endpoints: [{ name: "sql", protocol: "tcp", host: "127.0.0.1", port }],
      lifecycle: "running",
      health: "healthy",
      wakeEnabled: true,
      currentOperation: undefined,
      exit: undefined,
      error: undefined,
    }),
  };
  const composition = {
    members: [{ id: database.id, activation: "eager" as const }],
    dependencies: [],
  };
  const stack: Stack = {
    id: SYNC_STACK_ID,
    services: {
      create: unusedSyncFn,
      list: Effect.succeed([database]),
      get: (id) =>
        id === database.id
          ? Effect.succeed(database)
          : Effect.fail(new StackError({ operation: "get", message: "unknown instance" })),
    },
    listenAddress: { get: Effect.succeed("127.0.0.1" as const) },
    apiTls: { get: Effect.undefined },
    credentials: { get: unusedSync },
    composition: {
      plan: () => Effect.succeed([]),
      describe: Effect.succeed(composition),
      supabase: unusedSyncFn,
      configure: unusedSyncFn,
      start: unusedSync,
      stop: unusedSync,
      restart: unusedSync,
    },
    startupEndpointChanges: unusedSync,
    stop: unusedSync,
    destroy: unusedSync,
    gateway: unusedGateway,
    commands: { run: unusedSyncFn },
  };
  const identity = { projectRoot: workdir, branchContext: "main", stackName: "default" };
  return Layer.succeed(StackApi, {
    create: unusedSyncFn,
    open: () => Effect.succeed(stack),
    discover: () => Effect.die("unused"),
    find: (options) =>
      Effect.succeed(
        Option.some({
          definition: {
            id: stack.id,
            identity,
            runtime: "native" as const,
            instances: [],
            composition,
            lifetime: "detached" as const,
          },
          host: undefined,
        }).pipe(
          Option.filter(() => registered && (!("name" in options) || options.name === undefined)),
        ),
      ),
    findDeleted: () => Effect.die("unused"),
  });
}

function setup(workdir: string, opts: SetupOpts = {}) {
  const out = mockOutput({
    format: opts.format,
    promptConfirmResponses: opts.promptConfirmResponses,
    promptSelectResponses: opts.promptSelectResponses,
    promptTextResponses: opts.promptTextResponses,
  });
  const telemetry = mockTelemetryStateTracked();
  const localPostgresImageChecks: Array<true> = [];
  const platformApi = mockCommandPlatformApiService({});
  // Backs `resetLocalDatabase`'s real, native container-recreate, reached when the
  // recovery-reset offer is accepted.
  const child = mockContainerCliSpawner(
    defaultLocalResetRoute("test", { running: opts.resetShouldFail !== true }),
  );
  const seam = Layer.succeed(DeclarativeSeam, {
    ensureLocalDatabaseStarted: Effect.void,
    ensureLocalPostgresImageCurrent: Effect.sync(() => {
      localPostgresImageChecks.push(true);
    }).pipe(
      Effect.flatMap(() =>
        opts.staleLocalImage === true
          ? Effect.fail(
              new DeclarativeShadowDbError({
                message: "local Postgres container image is stale",
              }),
            )
          : Effect.void,
      ),
    ),
  });
  const dbExec: string[] = [];
  const dbBatches: Array<ReadonlyArray<string>> = [];
  // The default `[db] shadow_port` (none of these tests override it). The migrations-catalog
  // shadow also connects through this fake `DbConnection`, so its SQL must be excluded from
  // `dbExec`, which every "not yet applied" assertion expects to stay empty until real apply.
  const SHADOW_PORT = 54320;
  const dbConnectPorts: number[] = [];
  let applyFailuresLeft = opts.applyFails === true ? 1 : 0;
  const takeApplyFailure = (statements: ReadonlyArray<string>) => {
    const index = applyFailuresLeft > 0 ? statements.findIndex((s) => s.startsWith("ALTER")) : -1;
    if (index >= 0) applyFailuresLeft--;
    return index;
  };
  const dbConn = Layer.succeed(DbConnection, {
    connect: (cfg: PgConnInput) => {
      if (cfg.port !== SHADOW_PORT) dbConnectPorts.push(cfg.port);
      return Effect.succeed({
        exec: (sql: string) =>
          takeApplyFailure([sql]) >= 0
            ? Effect.fail(new DbExecError({ message: "boom" }))
            : Effect.sync(() => {
                if (cfg.port !== SHADOW_PORT) dbExec.push(sql);
              }),
        execBatch: (statements: ReadonlyArray<DbBatchStatement>) => {
          const sql = statements.map((statement) => statement.sql);
          const failureIndex = takeApplyFailure(sql);
          return failureIndex >= 0
            ? Effect.fail(new DbExecError({ message: "boom", statementIndex: failureIndex }))
            : Effect.sync(() => {
                if (cfg.port !== SHADOW_PORT) {
                  dbBatches.push(sql);
                  dbExec.push(...sql);
                }
              });
        },
        query: (sql: string) =>
          Effect.sync(() => {
            if (cfg.port !== SHADOW_PORT) dbExec.push(sql);
            return [];
          }),
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
      });
    },
  });
  const resolver = Layer.succeed(DbConfigResolver, {
    resolveConnection: ({ target }) =>
      Effect.succeed({
        conn: {
          host: "127.0.0.1",
          port: opts.stackBackend === true ? STACK_APPLY_PORT : 54322,
          user: "postgres",
          password: "postgres",
          database: "postgres",
        },
        isLocal: true,
        ref: Option.none(),
        target,
      }),
    resolvePoolerFallback: () => Effect.succeedNone,
  });
  const runtimeInfo = mockRuntimeInfo({ platform: "linux" });
  const processControl = mockProcessControl();
  const experimentalFlag = Layer.succeed(ExperimentalFlag, opts.experimental ?? true);
  const cliArgs = Layer.succeed(CliArgs, {
    args: opts.args ?? ["db", "schema", "declarative", "sync"],
  });
  const networkIdFlag = Layer.succeed(
    NetworkIdFlag,
    opts.networkId === undefined ? Option.none() : Option.some(opts.networkId),
  );
  const debugFlag = Layer.succeed(DebugFlag, false);
  const dockerRun = dockerRunLayer.pipe(
    Layer.provide(child.layer),
    Layer.provide(processControl.layer),
  );
  const nextFiles = opts.renderedFiles ?? [];
  const planErrors = [...(opts.planErrors ?? [])];
  let planCalls = 0;
  const planDebug: Array<boolean> = [];
  const declarativeExportCalls: Array<ReadonlyArray<string>> = [];
  const engine = Layer.succeed(
    PgDeltaEngine,
    PgDeltaEngine.of({
      diffExplicit: () => Effect.die("diffExplicit not used in sync tests"),
      diffDatabase: () => Effect.die("diffDatabase not used in sync tests"),
      exportDeclarativeSchema: (input) =>
        Effect.sync(() => {
          declarativeExportCalls.push(input.schema);
          return {
            files: [{ name: "public/tables/players.sql", sql: "create table players ();" }],
            manifest: { redactSecrets: true, scope: "database", profile: "supabase" },
          };
        }),
      planDeclarativeSchema: (input) =>
        Effect.gen(function* () {
          planCalls += 1;
          planDebug.push(input.debug);
          const planError = planErrors.shift();
          if (planError !== undefined) return yield* planError;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const extensionPath = path.join(workdir, "supabase", "schemas", "extension.sql");
          const extensionSql = yield* fs.exists(extensionPath).pipe(
            Effect.flatMap((exists) =>
              exists ? fs.readFileString(extensionPath) : Effect.succeed(""),
            ),
            Effect.mapError(
              (error) => new PgDeltaEngineError({ message: error.message, cause: error }),
            ),
          );
          const remainingExtensions = (opts.removals?.extensions ?? []).filter(
            (extension) => !extensionSql.includes(`"${extension}"`),
          );
          const extensionsRepaired =
            remainingExtensions.length < (opts.removals?.extensions.length ?? 0);
          return {
            changes: nextFiles.length > 0,
            sql:
              extensionsRepaired && opts.replannedDiffSql !== undefined
                ? opts.replannedDiffSql
                : (opts.diffSql ?? nextFiles.map((file) => file.sql).join("\n")),
            files: nextFiles,
            sourceRef: "migrations",
            targetRef: "declarative",
            removals:
              opts.removals === undefined
                ? undefined
                : { ...opts.removals, extensions: remainingExtensions },
          };
        }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
    }),
  );
  const recorder = recordingFileSystem();
  const layer = Layer.mergeAll(
    out.layer,
    configValuesLayer({
      output: out.layer,
      env: Option.match(opts.projectId ?? Option.some("test"), {
        onNone: () => ({}),
        onSome: (projectId) => ({ SUPABASE_PROJECT_ID: projectId }),
      }),
    }),
    telemetry.layer,
    mockContextualAnalytics().layer,
    commandRuntimeLayer(["db", "schema", "declarative", "sync"]).pipe(
      Layer.provide([Platform.layer, Platform.cryptoLayer]),
    ),
    seam,
    engine,
    mockLocalDockerEngineUnavailableLayer,
    dbConn,
    opts.realLayers === true
      ? realDbConfigResolver({
          workdir,
          dbConnection: dbConn,
          env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        })
      : resolver,
    mockCommandSettings({
      workdir,
      projectId: opts.projectId ?? Option.some("test"),
      ...(opts.stack === undefined ? {} : { stack: opts.stack }),
    }),
    mockTty({ stdinIsTty: opts.stdinIsTty ?? false, stdoutIsTty: false }),
    mockStdin(opts.stdinIsTty ?? false),
    experimentalFlag,
    cliArgs,
    Layer.succeed(YesFlag, opts.yes ?? false),
    networkIdFlag,
    Layer.succeed(DnsResolverFlag, "native"),
    debugFlag,
    // The local-reset bucket-seed core statically requires the (lazy) Management-API factory,
    // though it's never invoked on the local recovery reset.
    Layer.succeed(CommandPlatformApiFactory, {
      make: CommandPlatformApi.pipe(Effect.provide(platformApi.layer)),
    }),
    Platform.layer,
    Platform.cryptoLayer,
    recorder.layer,
    // `child.layer` must be listed after `Platform.layer` — `Layer.mergeAll` resolves a
    // duplicate service tag to whichever layer is listed last, so this mock overrides the real
    // `NodeServices` `ChildProcessSpawner` instead of the reverse.
    child.layer,
    runtimeInfo,
    processControl.layer,
    alwaysReadyHttpClientLayer,
    dockerRun,
    shadowCacheDisabledLayer,
    ...(opts.stackBackend === true
      ? [
          stackBackendLayer("stack"),
          syncStackApi(workdir, STACK_APPLY_PORT, opts.stackMissing !== true),
        ]
      : []),
  );
  return {
    layer,
    accessed: recorder.accessed,
    out,
    child,
    dbExec,
    dbBatches,
    dbConnectPorts,
    telemetry,
    localPostgresImageChecks,
    declarativeExportCalls,
    planDebug,
    processControl,
    get planCalls() {
      return planCalls;
    },
  };
}

const flags = (over: Partial<DbSchemaDeclarativeSyncFlags> = {}): DbSchemaDeclarativeSyncFlags => ({
  noCache: over.noCache ?? false,
  strictCoverage: over.strictCoverage ?? false,
  strictFunctionBodies: over.strictFunctionBodies ?? false,
  schema: over.schema ?? [],
  file: over.file ?? Option.none(),
  name: over.name ?? Option.none(),
  apply: over.apply ?? Option.none(),
  noApply: over.noApply ?? Option.none(),
  failOnDestructive: over.failOnDestructive ?? false,
  exitCode: over.exitCode ?? false,
});

const seedDeclarative = (workdir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(workdir, "supabase", "schemas");
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, "public.sql"), "create table a();");
  });

const disablePgDelta = (workdir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
    yield* fs.writeFileString(
      path.join(workdir, "supabase", "config.toml"),
      "[experimental.pgdelta]\nenabled = false\n",
    );
  });

const seedMigration = (workdir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const migrationsDir = path.join(workdir, "supabase", "migrations");
    yield* fs.makeDirectory(migrationsDir, { recursive: true });
    yield* fs.writeFileString(path.join(migrationsDir, "0001_init.sql"), "select 1;");
  });

const seedUuidDeclarative = (workdir: string, directory = "schemas") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(workdir, "supabase", directory);
    yield* fs.makeDirectory(path.join(dir, "schemas", "app", "tables"), { recursive: true });
    yield* fs.makeDirectory(path.join(dir, "schemas", "public", "views"), { recursive: true });
    yield* fs.writeFileString(
      path.join(dir, "schemas", "app", "tables", "members.sql"),
      [
        "create table app.members (",
        "  email text not null,",
        "  id uuid not null default extensions.uuid_generate_v4()",
        ");",
      ].join("\n"),
    );
    yield* fs.writeFileString(
      path.join(dir, "schemas", "public", "views", "members.sql"),
      "create view public.members as select * from app.members;\n",
    );
  });

const uuidLoadError = () =>
  new PgDeltaEngineError({
    message:
      "Declarative schema planning failed: shadow load stuck. Tip: split circular REFERENCES clauses.",
    cause: new Error("shadow load stuck"),
    diagnostics: [
      {
        code: "stuck_statement",
        severity: "error",
        message:
          "0001__schemas/app/tables/members.sql: function extensions.uuid_generate_v4() does not exist (failed identically in 6 rounds)",
      },
      {
        code: "stuck_statement",
        severity: "error",
        message: '0002__schemas/public/views/members.sql: relation "app.members" does not exist',
      },
    ],
  });

describe("db schema declarative sync integration", () => {
  const tmp = useTempWorkdir();

  it.effect("gate is open by default: runs without --experimental or any pgdelta config", () => {
    const s = setup(tmp.current, { experimental: false, diffSql: "" });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(s.out.rawChunks.some((c) => c.text.includes("No schema changes found"))).toBe(true);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("gate: fails when config disables pg-delta", () => {
    const { layer } = setup(tmp.current, { experimental: false });
    return Effect.gen(function* () {
      yield* disablePgDelta(tmp.current);
      yield* seedDeclarative(tmp.current);
      const error = yield* Effect.flip(dbSchemaDeclarativeSync(flags()));
      expect(error).toBeInstanceOf(DeclarativeNotEnabledError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--apply and --no-apply together with --experimental fail with the mutex error", () => {
    const { layer } = setup(tmp.current, { experimental: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ apply: Option.some(true), noApply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeMutuallyExclusiveFlagsError",
        message:
          "if any flags in the group [apply no-apply] are set none of the others can be; [apply no-apply] were all set",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "--apply and --no-apply together without --experimental fail with the gate error, not the mutex error",
    () => {
      const { layer } = setup(tmp.current, { experimental: false });
      return Effect.gen(function* () {
        yield* disablePgDelta(tmp.current);
        const error = yield* Effect.flip(
          dbSchemaDeclarativeSync(flags({ apply: Option.some(true), noApply: Option.some(true) })),
        );
        expect(error).toBeInstanceOf(DeclarativeNotEnabledError);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "--apply and --no-apply together with SUPABASE_EXPERIMENTAL env (no --experimental flag) fail with the mutex error",
    () => {
      const { layer } = setup(tmp.current, { experimental: false });
      const ENV = "SUPABASE_EXPERIMENTAL";
      return Effect.gen(function* () {
        const error = yield* withConfigEnv(
          { [ENV]: "1" },
          Effect.flip(
            dbSchemaDeclarativeSync(
              flags({ apply: Option.some(true), noApply: Option.some(true) }),
            ),
          ),
        );
        expect(error).toMatchObject({
          _tag: "DeclarativeMutuallyExclusiveFlagsError",
          message:
            "if any flags in the group [apply no-apply] are set none of the others can be; [apply no-apply] were all set",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "an explicit --experimental=false closes the gate even when SUPABASE_EXPERIMENTAL is set",
    () => {
      const { layer } = setup(tmp.current, {
        experimental: false,
        args: ["db", "schema", "declarative", "sync", "--experimental=false"],
      });
      const ENV = "SUPABASE_EXPERIMENTAL";
      return Effect.gen(function* () {
        yield* disablePgDelta(tmp.current);
        const error = yield* withConfigEnv(
          { [ENV]: "1" },
          Effect.flip(dbSchemaDeclarativeSync(flags())),
        );
        expect(error).toBeInstanceOf(DeclarativeNotEnabledError);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "--apply and --no-apply together with SUPABASE_EXPERIMENTAL set only in the project .env fail with the mutex error",
    () => {
      const { layer } = setup(tmp.current, { experimental: false });
      return withEmptyConfigEnv(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tmp.current, "supabase", ".env"),
            "SUPABASE_EXPERIMENTAL=true\n",
          );
          const error = yield* Effect.flip(
            dbSchemaDeclarativeSync(
              flags({ apply: Option.some(true), noApply: Option.some(true) }),
            ),
          );
          expect(error).toMatchObject({
            _tag: "DeclarativeMutuallyExclusiveFlagsError",
            message:
              "if any flags in the group [apply no-apply] are set none of the others can be; [apply no-apply] were all set",
          });
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect("rejects --apply=false --no-apply as a conflict", () => {
    // The gate runs first, so `--experimental` is required here for the mutex error to surface.
    const { layer } = setup(tmp.current, { experimental: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ apply: Option.some(false), noApply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeMutuallyExclusiveFlagsError",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when there are no declarative files", () => {
    const s = setup(tmp.current, { experimental: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(dbSchemaDeclarativeSync(flags()));
      expect(error).toMatchObject({
        message: expect.stringContaining("no declarative schema found"),
      });
      expect(stripAnsi(s.out.stderrText)).not.toContain("WARNING: found declarative schema files");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("warns when the tree still lives under the former supabase/database default", () => {
    const s = setup(tmp.current, { experimental: true });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const formerDir = path.join(tmp.current, "supabase", "database");
      yield* fs.makeDirectory(formerDir, { recursive: true });
      yield* fs.writeFileString(path.join(formerDir, "public.sql"), "create table a();");
      const exit = yield* Effect.exit(dbSchemaDeclarativeSync(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stripAnsi(s.out.stderrText)).toContain(
        "WARNING: found declarative schema files in supabase/database, but the default declarative directory is now supabase/schemas.",
      );
      expect(stripAnsi(s.out.stderrText)).toContain(
        'Set `experimental.pgdelta.declarative_schema_path` to `"./database"` in supabase/config.jsonc',
      );
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("non-interactive default dry-run does not check the local Postgres image", () => {
    const s = setup(tmp.current, {
      experimental: true,
      staleLocalImage: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags());
      const migrations = yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations"));
      expect(migrations).toHaveLength(1);
      expect(s.localPostgresImageChecks).toEqual([]);
      expect(s.dbExec).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--apply checks the local Postgres image before applying", () => {
    const s = setup(tmp.current, {
      experimental: true,
      staleLocalImage: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ apply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeShadowDbError",
        message: "local Postgres container image is stale",
      });
      expect(s.localPostgresImageChecks).toHaveLength(1);
      expect(s.dbExec).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--no-apply skips the local Postgres image check", () => {
    const s = setup(tmp.current, {
      experimental: true,
      staleLocalImage: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      const migrations = yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations"));
      expect(migrations).toHaveLength(1);
      expect(s.localPostgresImageChecks).toEqual([]);
      expect(s.dbExec).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--yes bypasses the bootstrap prompt when no declarative files exist", () => {
    // No `promptConfirmResponses` are queued, so reaching the prompt would also error.
    const s = setup(tmp.current, { experimental: true, stdinIsTty: false, yes: true, diffSql: "" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) })),
      );
      const causeText = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(causeText).not.toContain("no declarative schema found");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("bootstrap prints the declarative-schema-written line after generating", () => {
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: true,
      diffSql: "",
      promptConfirmResponses: [true], // generate a new one? yes (no migrations → no reset prompt)
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      const line = `Declarative schema written to ${path.join("supabase", "schemas")}\n`;
      const written = s.out.rawChunks
        .map((c) => ({ text: stripAnsi(c.text), stream: c.stream }))
        .filter((c) => c.text === line);
      expect(written).toHaveLength(1);
      expect(written[0]?.stream).toBe("stderr");
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "schemas", "public", "tables", "players.sql"),
        ),
      ).toBe(true);
      expect(s.declarativeExportCalls).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--yes bootstrap prints the declarative-schema-written line too", () => {
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: false,
      yes: true,
      diffSql: "",
    });
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(
        s.out.rawChunks.map((c) => ({ text: stripAnsi(c.text), stream: c.stream })),
      ).toContainEqual({
        text: `Declarative schema written to ${path.join("supabase", "schemas")}\n`,
        stream: "stderr",
      });
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("bootstrap with migrations offers a local reset and never a target choice", () => {
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: true,
      diffSql: "",
      promptConfirmResponses: [true, false], // [generate a new one? yes][reset? no]
    });
    return Effect.gen(function* () {
      yield* seedMigration(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(s.out.promptSelectCalls).toEqual([]);
      expect(s.out.promptConfirmCalls.map((call) => call.message)).toEqual([
        "No declarative schema found. Generate a new one ?",
        "Reset local database to match migrations first? (local data will be lost)",
      ]);
      expect(localResetRemovedContainers(s.child.spawned)).toEqual([]);
      expect(s.declarativeExportCalls).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect(
    "bootstrap without migrations generates from the local database without a reset offer",
    () => {
      const s = setup(tmp.current, {
        experimental: true,
        stdinIsTty: true,
        diffSql: "",
        promptConfirmResponses: [true],
      });
      return Effect.gen(function* () {
        yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
        expect(s.out.promptConfirmCalls).toHaveLength(1);
        expect(s.localPostgresImageChecks).toHaveLength(1);
        expect(s.declarativeExportCalls).toHaveLength(1);
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("bootstrap --yes with migrations resets the local database without prompting", () => {
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: false,
      yes: true,
      diffSql: "",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedMigration(tmp.current);
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "config.toml"),
        'project_id = "test"\n',
      );
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(localResetRemovedContainers(s.child.spawned)).toContain("supabase_db_test");
      expect(s.declarativeExportCalls).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("bootstrap local target checks the local Postgres image", () => {
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: true,
      staleLocalImage: true,
      promptConfirmResponses: [true], // generate a new one? yes
    });
    return Effect.gen(function* () {
      yield* seedMigration(tmp.current);
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ noCache: true, noApply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeShadowDbError",
        message: "local Postgres container image is stale",
      });
      expect(s.localPostgresImageChecks).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("bootstrap: an unreadable migrations path is treated as no migrations", () => {
    // Seeding `supabase/migrations` as a file makes the probe's list fail with ENOTDIR.
    const s = setup(tmp.current, {
      experimental: true,
      stdinIsTty: true,
      diffSql: "",
      promptConfirmResponses: [true], // generate a new one? yes (no reset prompt: no migrations)
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "migrations"),
        "not a directory",
      );
      const exit = yield* Effect.exit(
        dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) })),
      );
      const causeText = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(causeText).not.toContain("failed to read directory");
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "schemas", "public", "tables", "players.sql"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("empty diff prints 'No schema changes found' and writes nothing", () => {
    const s = setup(tmp.current, { experimental: true, diffSql: "" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(s.out.rawChunks.some((c) => c.text.includes("No schema changes found"))).toBe(true);
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect.each([
    { value: "1", debug: true },
    { value: "", debug: false },
  ])('passes PGDELTA_DEBUG="$value" through to the pg-delta planner', ({ value, debug }) => {
    const s = setup(tmp.current, { experimental: true, diffSql: "" });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(s.planDebug).toEqual([debug]);
    }).pipe(Effect.provide(s.layer), (body) => withConfigEnv({ PGDELTA_DEBUG: value }, body));
  });

  it.effect(
    "--no-apply: writes the timestamped migration, surfaces drop warnings, no apply",
    () => {
      const s = setup(tmp.current, {
        experimental: true,
        diffSql: "ALTER TABLE a ADD COLUMN b int;\nDROP TABLE c;\n",
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedDeclarative(tmp.current);
        yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
        const migrations = yield* fs.readDirectory(
          path.join(tmp.current, "supabase", "migrations"),
        );
        expect(migrations).toHaveLength(1);
        expect(migrations[0]).toMatch(/^\d{14}_declarative_sync\.sql$/);
        expect(
          s.out.rawChunks.some((c) => c.text.includes("Found destructive changes in schema diff")),
        ).toBe(true);
        expect(s.dbExec).toEqual([]); // not applied
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect.each([
    {
      mode: "--no-apply",
      apply: Option.none<boolean>(),
      noApply: Option.some(true),
      stdinIsTty: false,
    },
    {
      mode: "--apply",
      apply: Option.some(true),
      noApply: Option.none<boolean>(),
      stdinIsTty: false,
    },
    {
      mode: "interactive",
      apply: Option.none<boolean>(),
      noApply: Option.none<boolean>(),
      stdinIsTty: true,
    },
  ])(
    "--fail-on-destructive ($mode): refuses drops before any prompt and writes nothing",
    ({ apply, noApply, stdinIsTty }) => {
      const s = setup(tmp.current, {
        experimental: true,
        stdinIsTty,
        diffSql: "ALTER TABLE a ADD COLUMN b int;\nDROP TABLE c;\n",
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedDeclarative(tmp.current);
        const error = yield* dbSchemaDeclarativeSync(
          flags({ apply, noApply, failOnDestructive: true }),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(DeclarativeDestructiveChangesError);
        expect(error).toMatchObject({ detail: expect.stringContaining("DROP TABLE c") });
        expect(s.out.promptTextCalls).toEqual([]);
        expect(s.out.promptConfirmCalls).toEqual([]);
        expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
        expect(s.dbExec).toEqual([]);
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("--fail-on-destructive still writes a migration without drops", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(
        flags({ noApply: Option.some(true), failOnDestructive: true }),
      );
      const migrations = yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations"));
      expect(migrations).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--apply: batches the migration and history through the native session", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) }));
      expect(s.dbBatches).toContainEqual([
        "ALTER TABLE a ADD COLUMN b int",
        expect.stringContaining("supabase_migrations.schema_migrations"),
      ]);
      expect(localResetRemovedContainers(s.child.spawned)).toEqual([]);
      expect(s.out.rawChunks.some((c) => c.text.includes("Migration applied successfully"))).toBe(
        true,
      );
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("fails on an unknown --stack before planning on the stack backend", () => {
    const s = setup(tmp.current, { experimental: true, stackBackend: true, stack: "typo" });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      /* `--no-apply` never connects to the local database, so only the up-front check can fail. */
      const error = yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(false) })).pipe(
        Effect.flip,
      );
      expect(error.message).toBe('The local stack "typo" does not exist for this project.');
      expect(s.dbConnectPorts).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--apply on the stack backend uses stack credentials, not toml.port", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      stackBackend: true,
    });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) }));
      expect(s.dbConnectPorts).toContain(STACK_APPLY_PORT);
      expect(s.dbConnectPorts).not.toContain(54322);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--apply on the stack backend points a missing stack at supabase start", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      stackBackend: true,
      stackMissing: true,
    });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const error = yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) })).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeApplyError",
        message: "The local stack is not running.",
        suggestion: `Run \`supabase start\` in ${tmp.current}.`,
      });
      expect(s.dbConnectPorts).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect(
    "on the stack backend a failed apply saves its debug bundle outside supabase/.temp",
    () => {
      const s = setup(tmp.current, {
        experimental: true,
        diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
        stackBackend: true,
        applyFails: true,
      });
      return Effect.andThen(
        seedLegacyStateDecoys(tmp.current),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* seedDeclarative(tmp.current);
          const error = yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) })).pipe(
            Effect.flip,
          );
          expect(error._tag).toBe("DeclarativeApplyError");
          const pgdeltaRoot = path.join(tmp.current, ".supabase", "tmp", "pgdelta");
          const projectRoots = yield* fs.readDirectory(pgdeltaRoot);
          expect(projectRoots).toHaveLength(1);
          expect(yield* fs.exists(path.join(pgdeltaRoot, projectRoots[0] ?? "", "debug"))).toBe(
            true,
          );
          expect(legacyStateAccesses(s.accessed)).toEqual([]);
        }).pipe(Effect.provide(s.layer)),
      );
    },
  );

  it.effect("refuses a known implicit-extension load failure under --yes", () => {
    const s = setup(tmp.current, {
      yes: true,
      planErrors: [uuidLoadError()],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedUuidDeclarative(tmp.current);
      const error = yield* dbSchemaDeclarativeSync(flags()).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DeclarativeCompatibilityError",
        message: expect.stringContaining("schemas/app/tables/members.sql:3"),
      });
      expect(error).toMatchObject({
        message: expect.stringContaining("uuid-ossp"),
        suggestion: expect.stringContaining("supabase db schema declarative generate --overwrite"),
      });
      expect(
        yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(error),
      ).not.toContain("extension.sql");
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("adds a missing load-time extension declaration and re-plans", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      planErrors: [uuidLoadError()],
      promptSelectResponses: ["repair"],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedUuidDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(s.planCalls).toBe(2);
      expect(
        yield* fs.readFileString(path.join(tmp.current, "supabase", "schemas", "extension.sql")),
      ).toBe('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA "extensions";\n');
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("stages a complete next export without changing the active tree", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      planErrors: [uuidLoadError()],
      promptSelectResponses: ["stage"],
      promptConfirmResponses: [false], // decline the staged export's reset offer
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedUuidDeclarative(tmp.current);
      const activeMember = path.join(
        tmp.current,
        "supabase",
        "schemas",
        "schemas",
        "app",
        "tables",
        "members.sql",
      );
      const before = yield* fs.readFileString(activeMember);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(yield* fs.readFileString(activeMember)).toBe(before);
      expect(
        yield* fs.readFileString(
          path.join(tmp.current, "supabase", "schemas-next", "public", "tables", "players.sql"),
        ),
      ).toBe("create table players ();");
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "schemas-next", ".pgdelta-export.json"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("stages beside a custom active path and preserves --schema for adoption", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      planErrors: [uuidLoadError()],
      promptSelectResponses: ["stage"],
      promptConfirmResponses: [false], // decline the staged export's reset offer
    });

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedUuidDeclarative(tmp.current, "custom-declarative");
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "config.toml"),
        [
          "[experimental.pgdelta]",
          "enabled = true",
          'declarative_schema_path = "./custom-declarative"',
          "",
        ].join("\n"),
      );
      const activeMember = path.join(
        tmp.current,
        "supabase",
        "custom-declarative",
        "schemas",
        "app",
        "tables",
        "members.sql",
      );
      const before = yield* fs.readFileString(activeMember);
      yield* dbSchemaDeclarativeSync(flags({ schema: ["app"], noApply: Option.some(true) }));

      expect(yield* fs.readFileString(activeMember)).toBe(before);
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "custom-declarative-next", ".pgdelta-export.json"),
        ),
      ).toBe(true);
      expect(s.declarativeExportCalls).toEqual([["app"]]);
      expect(stripAnsi(s.out.stderrText)).toContain(
        "rm -rf supabase/custom-declarative && mv supabase/custom-declarative-next supabase/custom-declarative",
      );
      expect(stripAnsi(s.out.stderrText)).toContain(
        "supabase db schema declarative sync --no-apply --schema app --experimental",
      );
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("refuses extension-managed legacy gaps under --yes instead of writing drops", () => {
    const s = setup(tmp.current, {
      experimental: true,
      yes: true,
      diffSql:
        "select cron.unschedule('refresh download metrics');\nDROP EXTENSION \"pgcrypto\";\n",
      removals: {
        extensions: ["pg_cron", "pgcrypto", "uuid-ossp"],
        extensionIntents: [
          { extension: "pg_cron", intentKind: "job", key: "refresh download metrics" },
        ],
      },
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      const error = yield* dbSchemaDeclarativeSync(flags()).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "DeclarativeCompatibilityError",
        message: expect.stringContaining(
          "This supabase/schemas tree looks like a legacy pg-delta export.",
        ),
        suggestion: expect.stringContaining(
          "Upgrade without changing the active supabase/schemas tree:",
        ),
      });
      expect(error).toMatchObject({
        message: expect.stringContaining("  Extension-managed objects: pg_cron job refresh"),
      });
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("writes cron job and pgmq queue removals without a legacy-export refusal", () => {
    const s = setup(tmp.current, {
      yes: true,
      diffSql: "select cron.unschedule('refresh metrics');\nselect pgmq.drop_queue('emails');\n",
      removals: {
        extensions: [],
        extensionIntents: [
          { extension: "pg_cron", intentKind: "job", key: "refresh metrics" },
          { extension: "pgmq", intentKind: "queue", key: "emails" },
        ],
      },
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      const migrationsDir = path.join(tmp.current, "supabase", "migrations");
      const [migration] = yield* fs.readDirectory(migrationsDir);
      const sql = yield* fs.readFileString(path.join(migrationsDir, migration ?? ""));
      expect(sql).toContain("cron.unschedule('refresh metrics')");
      expect(sql).toContain("pgmq.drop_queue('emails')");
      expect(stripAnsi(s.out.stderrText)).not.toContain("legacy pg-delta export");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("directs pg_net users to enable Database Webhooks before writing", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      diffSql: 'DROP EXTENSION "pg_net";\n',
      removals: { extensions: ["pg_net"], extensionIntents: [] },
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      const error = yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) })).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeCompatibilityError",
        message: expect.stringContaining('"webhooks": {\n      "enabled": true'),
      });
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect(
    "continues with intentional legacy extension removals only after explicit choice",
    () => {
      const s = setup(tmp.current, {
        stdinIsTty: true,
        diffSql: 'DROP EXTENSION "pgcrypto";\n',
        removals: { extensions: ["pgcrypto"], extensionIntents: [] },
        promptSelectResponses: ["continue"],
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedDeclarative(tmp.current);
        yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
        expect(
          yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations")),
        ).toHaveLength(1);
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("repairs the active tree in place when the user picks the advanced choice", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      diffSql: 'DROP EXTENSION "pgcrypto";\n',
      replannedDiffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      removals: { extensions: ["pgcrypto"], extensionIntents: [] },
      promptSelectResponses: ["repair"],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(
        yield* fs.readFileString(path.join(tmp.current, "supabase", "schemas", "extension.sql")),
      ).toBe('CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";\n');
      expect(s.planCalls).toBe(2);
      expect(
        yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations")),
      ).toHaveLength(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("stages a next export from the repair prompt without touching the tree", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      diffSql: 'DROP EXTENSION "pgcrypto";\n',
      removals: { extensions: ["pgcrypto"], extensionIntents: [] },
      promptSelectResponses: ["stage"],
      promptConfirmResponses: [false], // decline the staged export's reset offer
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "schemas-next", ".pgdelta-export.json"),
        ),
      ).toBe(true);
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "schemas", "extension.sql"))).toBe(
        false,
      );
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
      expect(stripAnsi(s.out.stderrText)).toContain(
        "rm -rf supabase/schemas && mv supabase/schemas-next supabase/schemas",
      );
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("staged export names its live-database source and honors the reset offer", () => {
    // `resetLocalDatabase` resolves its own project id from `@supabase/config`; pin it so the
    // recreated container name matches the spawner route's assumption.
    const s = setup(tmp.current, {
      stdinIsTty: true,
      diffSql: 'DROP EXTENSION "pgcrypto";\n',
      removals: { extensions: ["pgcrypto"], extensionIntents: [] },
      promptSelectResponses: ["stage"],
      promptConfirmResponses: [true], // accept the staged export's reset offer
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "config.toml"),
        'project_id = "test"\n',
      );
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(stripAnsi(s.out.stderrText)).toContain(
        "Exporting from the running local database (not the migrations state).",
      );
      expect(localResetRemovedContainers(s.child.spawned)).toContain("supabase_db_test");
      expect(
        yield* fs.exists(
          path.join(tmp.current, "supabase", "schemas-next", ".pgdelta-export.json"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("cancels compatibility resolution without schema or migration writes", () => {
    const s = setup(tmp.current, {
      stdinIsTty: true,
      diffSql: 'DROP EXTENSION "uuid-ossp";\n',
      removals: { extensions: ["uuid-ossp"], extensionIntents: [] },
      promptSelectResponses: ["cancel"],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "schemas", "extension.sql"))).toBe(
        false,
      );
    }).pipe(Effect.provide(s.layer));
  });

  it.effect.each([
    { name: "alone", apply: Option.none<boolean>() },
    { name: "with --apply", apply: Option.some(true) },
  ])(
    "--exit-code $name exits 2 on a diff, printing the SQL without prompting, writing or applying",
    ({ apply }) => {
      const s = setup(tmp.current, {
        stdinIsTty: true,
        diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedDeclarative(tmp.current);
        yield* dbSchemaDeclarativeSync(flags({ exitCode: true, apply }));
        expect(s.processControl.exitCode).toBe(2);
        expect(s.out.stderrText).toContain("ALTER TABLE a ADD COLUMN b int;");
        expect(s.out.stderrText).toContain("Exiting 2: schema changes found (--exit-code).");
        expect(s.out.promptTextCalls).toEqual([]);
        expect(s.out.promptConfirmCalls).toEqual([]);
        expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
        expect(s.dbExec).toEqual([]);
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("--exit-code with --fail-on-destructive refuses drops instead of exiting 2", () => {
    const s = setup(tmp.current, { diffSql: "ALTER TABLE a ADD COLUMN b int;\nDROP TABLE c;\n" });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ exitCode: true, failOnDestructive: true })),
      );
      expect(error).toBeInstanceOf(DeclarativeDestructiveChangesError);
      expect(error).toMatchObject({
        suggestion: expect.stringContaining("without --fail-on-destructive and --exit-code"),
      });
      expect(s.processControl.exitCode).toBeUndefined();
    }).pipe(Effect.provide(s.layer));
  });

  it.effect.each([
    { diffSql: "", exitCode: undefined, changed: false, destructive: [] },
    {
      diffSql: "ALTER TABLE a ADD COLUMN b int;\nDROP TABLE c;\n",
      exitCode: 2,
      changed: true,
      destructive: [expect.stringContaining("DROP TABLE c")],
    },
  ])(
    "--exit-code with json output reports changed=$changed as a result",
    ({ diffSql, exitCode, changed, destructive }) => {
      const s = setup(tmp.current, { format: "json", diffSql });
      return Effect.gen(function* () {
        yield* seedDeclarative(tmp.current);
        yield* dbSchemaDeclarativeSync(flags({ exitCode: true }));
        expect(s.processControl.exitCode).toBe(exitCode);
        expect(JSON.parse(s.out.stdoutText)).toEqual({
          changed,
          sql: diffSql,
          destructive,
          message: changed ? "Schema changes found." : "No schema changes found.",
        });
        expect(s.out.stderrText).not.toContain("Exiting 2");
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("--exit-code keeps exit 2 when stdout closes before the json result", () => {
    const s = setup(tmp.current, { format: "json", diffSql: "ALTER TABLE a ADD COLUMN b int;\n" });
    const analytics = mockContextualAnalytics();
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const merged = flags({ exitCode: true });
      const exit = yield* dbSchemaDeclarativeSync(merged).pipe(
        Effect.updateService(Output, (output) => ({
          ...output,
          result: () => Effect.die(new StdoutClosedError()),
        })),
        Effect.exit,
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(s.processControl.exitCode).toBe(2);
      expect(analytics.captured[0]?.properties.exit_code).toBe(2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          s.layer,
          analytics.layer,
          commandRuntimeLayer(["db", "schema", "declarative", "sync"]).pipe(
            Layer.provide([Platform.layer, Platform.cryptoLayer]),
          ),
          Stdio.layerTest({ args: Effect.succeed(["db", "schema", "declarative", "sync"]) }),
        ),
      ),
    );
  });

  it.effect("--exit-code drift is recorded as exit 2 by the real command wrapper", () => {
    const s = setup(tmp.current, { diffSql: "ALTER TABLE a ADD COLUMN b int;\n" });
    const analytics = mockContextualAnalytics();
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const merged = flags({ exitCode: true });
      yield* dbSchemaDeclarativeSync(merged);
      expect(analytics.captured[0]?.properties.exit_code).toBe(2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          s.layer,
          analytics.layer,
          commandRuntimeLayer(["db", "schema", "declarative", "sync"]).pipe(
            Layer.provide([Platform.layer, Platform.cryptoLayer]),
          ),
          Stdio.layerTest({ args: Effect.succeed(["db", "schema", "declarative", "sync"]) }),
        ),
      ),
    );
  });

  it.effect.each(["json", "stream-json"] as const)(
    "sync without --exit-code emits no %s result",
    (format) => {
      const s = setup(tmp.current, { format, diffSql: "" });
      return Effect.gen(function* () {
        yield* seedDeclarative(tmp.current);
        yield* dbSchemaDeclarativeSync(flags());
        expect(s.out.stdoutText).toBe("");
        expect(s.out.events).toEqual([]);
        expect(s.out.stderrText).toContain("No schema changes found");
        expect(s.processControl.exitCode).toBeUndefined();
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("--exit-code leaves the exit code unset when there is no diff", () => {
    const s = setup(tmp.current, { diffSql: "" });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ exitCode: true }));
      expect(s.processControl.exitCode).toBeUndefined();
      expect(s.out.stderrText).toContain("No schema changes found");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--exit-code refuses to bootstrap or reset even with --yes", () => {
    const s = setup(tmp.current, { stdinIsTty: true, yes: true });
    return Effect.gen(function* () {
      yield* seedMigration(tmp.current);
      const error = yield* Effect.flip(dbSchemaDeclarativeSync(flags({ exitCode: true })));
      expect(error).toMatchObject({
        message: expect.stringContaining("no declarative schema found"),
      });
      expect(s.declarativeExportCalls).toEqual([]);
      expect(localResetRemovedContainers(s.child.spawned)).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect.each([
    {
      name: "a load failure",
      opts: { planErrors: [uuidLoadError()] },
      seed: seedUuidDeclarative,
    },
    {
      name: "a legacy export",
      opts: {
        diffSql: 'DROP EXTENSION "uuid-ossp";\n',
        removals: { extensions: ["uuid-ossp"], extensionIntents: [] },
      },
      seed: seedDeclarative,
    },
  ])("--exit-code refuses $name in a TTY instead of offering a repair", ({ opts, seed }) => {
    const s = setup(tmp.current, { stdinIsTty: true, ...opts });
    return Effect.gen(function* () {
      yield* seed(tmp.current);
      const error = yield* Effect.flip(dbSchemaDeclarativeSync(flags({ exitCode: true })));
      expect(error).toMatchObject({ _tag: "DeclarativeCompatibilityError" });
      expect(s.out.promptSelectCalls).toEqual([]);
      expect(s.processControl.exitCode).toBeUndefined();
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("suppresses the compatibility warning when a next export manifest is present", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: 'DROP EXTENSION "pgcrypto";\n',
      removals: { extensions: ["pgcrypto"], extensionIntents: [] },
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "schemas", ".pgdelta-export.json"),
        '{"formatVersion":1,"redactSecrets":true,"scope":"database"}',
      );
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      const output = stripAnsi(s.out.rawChunks.map((chunk) => chunk.text).join(""));
      expect(output).not.toContain("looks like a legacy pg-delta export");
      expect(output).toContain("Found destructive changes");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("--name overrides the migration filename stem", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(
        flags({ noApply: Option.some(true), name: Option.some("add_b") }),
      );
      const migrations = yield* fs.readDirectory(path.join(tmp.current, "supabase", "migrations"));
      expect(migrations[0]).toMatch(/^\d{14}_add_b\.sql$/);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect(
    "apply failure in a TTY offers reset+reapply and runs the reset natively in-process",
    () => {
      // `resetLocalDatabase` resolves its own project id from `@supabase/config`, independently
      // of the mocked `CommandSettings.projectId`; pin it so the recreated container name
      // matches the spawner route's assumption.
      const s = setup(tmp.current, {
        experimental: true,
        diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
        applyFails: true,
        stdinIsTty: true,
        promptConfirmResponses: [true], // accept the reset offer
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedDeclarative(tmp.current);
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", "config.toml"),
          'project_id = "test"\n',
        );
        yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) }));
        expect(s.out.rawChunks.some((c) => c.text.includes("Migration failed to apply"))).toBe(
          true,
        );
        expect(localResetRemovedContainers(s.child.spawned)).toContain("supabase_db_test");
        expect(localResetCreateArgs(s.child.spawned)).not.toBeUndefined();
        expect(s.out.rawChunks.some((c) => c.text.includes("Resetting local database"))).toBe(true);
        expect(
          s.out.rawChunks.some((c) =>
            c.text.includes("Database reset and all migrations applied successfully"),
          ),
        ).toBe(true);
        expect(
          yield* fs.exists(path.join(tmp.current, "supabase", ".temp", "pgdelta", "debug")),
        ).toBe(true);
        // `resetLocalDatabase`'s own body never touches telemetry, so the outer command's single
        // `Effect.ensuring` finalizer must still fire exactly once, not twice.
        expect(s.telemetry.flushCount).toBe(1);
      }).pipe(Effect.provide(s.layer));
    },
  );

  it.effect("surfaces the reset failure (not the apply error) when reset also fails", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      applyFails: true,
      stdinIsTty: true,
      promptConfirmResponses: [true], // accept the reset offer
      resetShouldFail: true, // …and the reset itself fails (local db not running)
    });
    return Effect.gen(function* () {
      yield* seedDeclarative(tmp.current);
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ apply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        message: "The local stack is not running.",
        suggestion: `Run \`supabase start\` in ${tmp.current}.`,
      });
      expect(
        s.out.rawChunks.some((c) =>
          c.text.includes("Database reset also failed: The local stack is not running."),
        ),
      ).toBe(true);
      expect(localResetRemovedContainers(s.child.spawned)).toEqual([]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("forwards --network-id to the recovery reset", () => {
    const s = setup(tmp.current, {
      experimental: true,
      diffSql: "ALTER TABLE a ADD COLUMN b int;\n",
      applyFails: true,
      stdinIsTty: true,
      promptConfirmResponses: [true], // accept the reset offer
      networkId: "my_net",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "config.toml"),
        'project_id = "test"\n',
      );
      yield* dbSchemaDeclarativeSync(flags({ apply: Option.some(true) }));
      const createArgs = localResetCreateArgs(s.child.spawned);
      const networkIndex = createArgs?.indexOf("--network") ?? -1;
      expect(networkIndex).toBeGreaterThanOrEqual(0);
      expect(createArgs?.[networkIndex + 1]).toBe("my_net");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("preserves ordered migration segments as separate files", () => {
    const s = setup(tmp.current, {
      experimental: true,
      renderedFiles: [
        {
          sequence: 1,
          name: "transactional",
          suffix: "_1",
          sql: "ALTER TABLE a ADD COLUMN b int;",
          transactionMode: "transactional",
        },
        {
          sequence: 2,
          name: "non_transactional",
          suffix: "_2",
          sql: "ALTER TYPE mood ADD VALUE 'fine';",
          transactionMode: "none",
        },
      ],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      yield* dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) }));
      const migrations = (yield* fs.readDirectory(
        path.join(tmp.current, "supabase", "migrations"),
      )).sort();
      expect(migrations).toHaveLength(2);
      expect(migrations[0]).toMatch(/^\d{14}_declarative_sync_1\.sql$/);
      expect(migrations[1]).toMatch(/^\d{14}_declarative_sync_2\.sql$/);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("rejects an unknown pg-delta transaction mode with its JSON-quoted value", () => {
    const transactionMode: string = "batched";
    const s = setup(tmp.current, {
      experimental: true,
      renderedFiles: [
        {
          sequence: 1,
          name: "transactional",
          suffix: "_1",
          sql: "ALTER TABLE a ADD COLUMN b int;",
          transactionMode: "transactional",
        },
        {
          sequence: 2,
          name: "batched",
          suffix: "_2",
          sql: "ALTER TYPE mood ADD VALUE 'fine';",
          transactionMode: transactionMode as PgDeltaRenderedFile["transactionMode"],
        },
      ],
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedDeclarative(tmp.current);
      const error = yield* Effect.flip(
        dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) })),
      );
      expect(error).toMatchObject({
        _tag: "DeclarativeApplyError",
        message: 'unknown pg-delta transaction mode "batched"',
      });
      expect(yield* fs.exists(path.join(tmp.current, "supabase", "migrations"))).toBe(false);
    }).pipe(Effect.provide(s.layer));
  });
});

describe("db schema declarative sync permissions through the real resolver", () => {
  const tmp = useTempWorkdir();
  const saveLinkedRef = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${tmp.current}/supabase/.temp`, { recursive: true });
    yield* fs.writeFileString(`${tmp.current}/supabase/.temp/project-ref`, VALID_REF);
  });

  it.effect("the bootstrap makes no Management API request", () => {
    const s = setup(tmp.current, {
      realLayers: true,
      experimental: true,
      stdinIsTty: true,
      diffSql: "",
      projectId: Option.some(VALID_REF),
      promptConfirmResponses: [true, false], // [generate a new one? yes][reset? no]
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      yield* saveLinkedRef;
      yield* seedMigration(tmp.current);
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      const exit = yield* Effect.exit(
        dbSchemaDeclarativeSync(flags({ noApply: Option.some(true) })),
      ).pipe(Effect.provide(s.layer));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(s.declarativeExportCalls).toHaveLength(1);
      expect(requests).toEqual([]);
      assertPermissionDrift({
        command: "db schema declarative sync",
        activeFlags: { "no-apply": true },
        requests: [],
        exact: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide([Platform.layer, Platform.cryptoLayer]),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });
});
