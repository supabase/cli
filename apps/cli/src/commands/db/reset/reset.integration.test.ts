import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Sink,
  Stream,
  Redacted,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { vi } from "vitest";

vi.mock("node:net", (importOriginal) =>
  Promise.all([
    import("../../../../tests/helpers/refuse-invalid-db-hosts.ts"),
    importOriginal<typeof import("node:net")>(),
  ]).then(([helper, net]) => helper.refuseInvalidDbHosts(net)),
);

import {
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
} from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  jsonResponse,
  withConfigEnv,
  withEmptyConfigEnv,
  withEnvVar,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockLocalDockerEngineUnavailableLayer,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  useTempWorkdir,
  sequentialExecBatch,
  transportFailure,
} from "../../../../tests/helpers/command-mocks.ts";
import {
  NO_TARGET,
  describeDbTargetSelection,
} from "../../../../tests/helpers/db-target-selection.ts";
import { branchListApi } from "../../../../tests/helpers/remote-selection.ts";
import { EXEC_FAILED_STATE } from "../../../../tests/helpers/docker-health.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  asRecordedRequests,
  provideEnv,
  realDbConfigResolver,
  realLinkedProjectCache,
  recordingProjectHttpClient,
  serveLinkedDatabase,
  stubManagementApi,
  type StubbedRequest,
} from "../../../../tests/helpers/permission-real-layers.ts";
import {
  cliConfigValuesTestLayer,
  configValuesLayer,
  flagInput,
} from "../../../../tests/helpers/config-values-layer.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { unusedGateway } from "../../../../tests/helpers/unused-stack.ts";
import {
  legacyStateAccesses,
  recordingFileSystem,
  seedLegacyStateDecoys,
} from "../../../../tests/helpers/legacy-state-guard.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../../../auth/command-platform-api-factory.service.ts";
import { ProjectRefNotLinkedError } from "../../../config/project-ref.errors.ts";
import {
  ProjectRefResolver,
  PROJECT_NOT_LINKED_MESSAGE,
} from "../../../config/project-ref.service.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  ExperimentalFlag,
  NetworkIdFlag,
  OutputFlag,
  YesFlag,
} from "../../../command-internal/global-flags.ts";
import type { OutputFormat } from "../../../shared/output/types.ts";
import { defaultSecretKey } from "../../../shared/stack-constants.ts";
import { dockerRunLayer } from "../../../command-internal/docker-run.layer.ts";
import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import { projectStateModeLayer } from "../../../shared/config/project-state-mode.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import {
  StackCatalogSetup,
  type StackCatalogSetupInput,
} from "../../../command-internal/stack-catalog-setup.ts";
import {
  StackError,
  type ServiceCreation,
  type ServiceInstance,
  type ServiceInstances,
  type StackCredentials,
  type Stack,
  type Observation,
} from "@supabase/stack/effect";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { dropObjectsEachSql, dropObjectsSql } from "../../../command-internal/drop-objects.ts";
import type {
  DbConnectionInput,
  ResolvedDbConnection,
} from "../../../command-internal/db-config.types.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { DbConfigConnectTempRoleError } from "../../../command-internal/db-config.errors.ts";
import { generateLocalJwt } from "../../../command-internal/local-jwt.ts";
import { HealthCheckTimeoutSeconds } from "../../../command-internal/db-bootstrap/health-check.ts";
import { LocalDockerEngine } from "../../../command-internal/db-bootstrap/local-db-running.ts";
import { DbConnectError, DbExecError } from "../../../command-internal/db-connection.errors.ts";
import {
  DbConnection,
  type PgConnInput,
  type DbSession,
} from "../../../command-internal/db-connection.service.ts";
import { dbReset } from "./reset.handler.ts";
import type { DbResetFlags } from "./reset.command.ts";
import { database15, selection } from "../../../../tests/helpers/pins.ts";
import { seedLock, unbundled } from "../../../../tests/helpers/stack-lock.ts";
import { classifyCliErrorActionability } from "../../../shared/telemetry/error-actionability.ts";
import { runtimeInfoLayer } from "../../../shared/runtime/runtime-info.layer.ts";

const LIST_MIGRATIONS =
  "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version";
const SELECT_SEEDS = "SELECT path, hash FROM supabase_migrations.seed_files";
const COUNT_REPLICATION_SLOTS =
  "SELECT COUNT(*) FROM pg_replication_slots WHERE database IN ('postgres', '_supabase')";

const CONN: PgConnInput = {
  host: "db.example.supabase.co",
  port: 5432,
  user: "postgres",
  password: "secret",
  database: "postgres",
};

const REMOTE_LINKED: DbResetFlags["remote"] = Option.some({ _tag: "Linked" });

const DEFAULT_FLAGS: DbResetFlags = {
  ...NO_TARGET,
  noSeed: Option.none(),
  sqlPaths: Option.none(),
  version: Option.none(),
  last: Option.none(),
};

/**
 * Tracks every `resolveConnection`/`resolvePoolerFallback` call so tests can prove a connection
 * was resolved exactly once per reset.
 */
function mockResolver(opts: {
  isLocal: boolean;
  ref?: string;
  omitRef?: boolean;
  resolveFails?: boolean;
}) {
  let calls = 0;
  const inputs: Array<DbConnectionInput> = [];
  const layer = Layer.succeed(DbConfigResolver, {
    resolveConnection: (input: DbConnectionInput) => {
      calls++;
      inputs.push(input);
      const resolvedRef = input.target.kind === "linked" ? input.target.ref : opts.ref;
      return opts.resolveFails === true
        ? Effect.fail(
            new DbConfigConnectTempRoleError({
              message: "failed to create login role: network error",
            }),
          )
        : Effect.succeed({
            conn: CONN,
            isLocal: opts.isLocal,
            ref:
              opts.omitRef === true || resolvedRef === undefined
                ? Option.none()
                : Option.some(resolvedRef),
            target: input.target,
          } satisfies ResolvedDbConnection);
    },
    resolvePoolerFallback: () => {
      calls++;
      return Effect.succeedNone;
    },
  });
  return {
    layer,
    get calls() {
      return calls;
    },
    get inputs() {
      return inputs;
    },
  };
}

/**
 * A single `DbConnection` mock shared by both the remote path (tracks `execs`/`queries` for
 * drop-schema/migrate/seed assertions) and the native local recreate path — `dbReset` composes
 * exactly one `DbConnection` layer.
 */
function mockConnection(
  opts: {
    remoteSeeds?: Readonly<Record<string, string>>;
    /** Sequence of `pg_replication_slots` counts returned on successive polls (defaults to `[0]` — drains immediately). */
    replicationSlotCounts?: ReadonlyArray<number>;
    /** Makes the `pg_replication_slots` COUNT query itself fail (permanent, non-retryable). */
    replicationSlotQueryFails?: boolean;
    /** Fails one exact statement with the given SQLSTATE `code` (or no code, for a non-PgError failure). */
    failStatement?: {
      readonly sql: string;
      readonly code?: string;
      readonly message: string;
      readonly hint?: string;
    };
    /** Like `failStatement`, for several statements. */
    failStatements?: ReadonlyArray<{
      readonly sql: string;
      readonly code?: string;
      readonly message: string;
      readonly hint?: string;
    }>;
    /** When set, an `exec` whose SQL contains this substring fails instead of succeeding. */
    execFailsOn?: string;
    execFailsMessage?: string;
    /** Refuses every connect, so the local recreate's Postgres readiness probe never succeeds. */
    neverConnectable?: boolean;
  } = {},
) {
  const execs: Array<string> = [];
  const queries: Array<{ sql: string; params?: ReadonlyArray<unknown> }> = [];
  let replicationCallIndex = 0;
  const layer = Layer.succeed(DbConnection, {
    connect: () => {
      if (opts.neverConnectable === true) {
        return Effect.fail(new DbConnectError({ message: "connection refused" }));
      }
      const session: DbSession = {
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
        exec: (sql: string): Effect.Effect<void, DbExecError> =>
          Effect.suspend((): Effect.Effect<void, DbExecError> => {
            if (opts.execFailsOn !== undefined && sql.includes(opts.execFailsOn)) {
              return Effect.fail(
                new DbExecError({ message: opts.execFailsMessage ?? "syntax error" }),
              );
            }
            execs.push(sql);
            const failure = [
              ...(opts.failStatement === undefined ? [] : [opts.failStatement]),
              ...(opts.failStatements ?? []),
            ].find((statement) => statement.sql === sql);
            if (failure !== undefined) {
              return Effect.fail(
                new DbExecError({
                  message: failure.message,
                  code: failure.code,
                  ...(failure.hint === undefined ? {} : { hint: failure.hint }),
                }),
              );
            }
            return Effect.void;
          }),
        query: (
          sql: string,
          params?: ReadonlyArray<unknown>,
        ): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DbExecError> =>
          Effect.suspend((): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DbExecError> => {
            queries.push({ sql, params });
            if (sql === SELECT_SEEDS) {
              return Effect.succeed(
                Object.entries(opts.remoteSeeds ?? {}).map(([path, hash]) => ({ path, hash })),
              );
            }
            if (sql === LIST_MIGRATIONS) return Effect.succeed([]);
            if (sql === COUNT_REPLICATION_SLOTS) {
              if (opts.replicationSlotQueryFails === true) {
                return Effect.fail(new DbExecError({ message: "connection reset" }));
              }
              const counts = opts.replicationSlotCounts ?? [0];
              const count = counts[Math.min(replicationCallIndex, counts.length - 1)] ?? 0;
              replicationCallIndex++;
              return Effect.succeed([{ count: String(count) }]);
            }
            return Effect.succeed([]);
          }),
        // A migration file's statements arrive as one batch; replay them through
        // `exec`/`query` so this suite's recordings and failure injection still apply.
        execBatch: (statements) => sequentialExecBatch(session)(statements),
      };
      return Effect.succeed(session);
    },
  });
  return {
    layer,
    get execs() {
      return execs;
    },
    get queries() {
      return queries;
    },
  };
}

const PROJECT_ID = "test";
const DB_ID = `supabase_db_${PROJECT_ID}`;
const KONG_ID = `supabase_kong_${PROJECT_ID}`;
const STORAGE_ID = `supabase_storage_${PROJECT_ID}`;
const REST_ID = `supabase_rest_${PROJECT_ID}`;
const POSTGREST_READY_PATH = "/rest-admin/v1/ready";

const HEALTHY_STATE = '{"Running":true,"Status":"running","Health":{"Status":"healthy"}}';
const STOPPED_STATE = '{"Running":false,"Status":"exited"}';

interface SpawnRecord {
  readonly args: ReadonlyArray<string>;
}

type RouteResult = {
  readonly exitCode?: number;
  readonly stdout?: ReadonlyArray<string>;
  readonly stderr?: ReadonlyArray<string>;
  /* The exit code resolves only once this completes, so a test can hold a spawn in flight. */
  readonly exitAfter?: Effect.Effect<void>;
};

function mockContainerCliSpawner(route: (args: ReadonlyArray<string>) => RouteResult) {
  const spawned: Array<SpawnRecord> = [];
  const encoder = new TextEncoder();

  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        spawned.push({ args });

        if (!ChildProcess.isStandardCommand(command)) {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "spawn failed",
          });
        }

        const result = route(args);
        const stdoutBytes = (result.stdout ?? []).map((line) => encoder.encode(`${line}\n`));
        const stderrBytes = (result.stderr ?? []).map((line) => encoder.encode(`${line}\n`));
        const exitCode = (result.exitAfter ?? Effect.void).pipe(
          Effect.as(ChildProcessSpawner.ExitCode(result.exitCode ?? 0)),
        );
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(6000 + spawned.length),
          stdout: Stream.fromIterable(stdoutBytes),
          stderr: Stream.fromIterable(stderrBytes),
          all: Stream.empty,
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
          isRunning: Effect.succeed(false),
          stdin: Sink.drain,
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );

  return {
    layer,
    get spawned() {
      return spawned;
    },
  };
}

function containerNameFromCreateArgs(args: ReadonlyArray<string>): string {
  const nameIndex = args.indexOf("--name");
  return nameIndex !== -1 ? (args[nameIndex + 1] ?? "unknown") : "unknown";
}

function fakeContainerId(name: string): string {
  return [...name]
    .map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(2, "0"))
    .join("")
    .padEnd(64, "0")
    .slice(0, 64);
}

const createArgs = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> | undefined =>
  spawned.find((s) => s.args[0] === "create")?.args;

// `docker ... rm -f <id>` puts the target at argv[3] (after the `-f` flag at argv[2]).
const removedContainers = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> =>
  spawned
    .filter((s) => s.args[0] === "container" && s.args[1] === "rm")
    .map((s) => s.args[3] ?? "");

const removedVolumes = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> =>
  spawned.filter((s) => s.args[0] === "volume" && s.args[1] === "rm").map((s) => s.args[3] ?? "");

const restartedContainers = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> =>
  spawned.filter((s) => s.args[0] === "restart").map((s) => s.args[1] ?? "");

const kongReloadCalls = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<SpawnRecord> =>
  spawned.filter((s) => s.args[0] === "exec" && s.args[1] === KONG_ID);

/** The three one-shot migrate jobs (`startSetupLocalDatabase`'s `DockerRun` calls). */
const dbSetupJobCalls = (spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<SpawnRecord> =>
  spawned.filter((s) => s.args[0] === "run" && s.args[1] === "--rm");

interface DefaultRouteOpts {
  readonly running?: boolean;
  readonly kongMissing?: boolean;
  readonly kongNotRunning?: boolean;
  readonly kongReloadFails?: boolean;
  readonly storageMissing?: boolean;
  readonly restartFails?: ReadonlyArray<string>;
}

function defaultLocalResetRoute(opts: DefaultRouteOpts = {}) {
  return (args: ReadonlyArray<string>): RouteResult => {
    if (args[0] === "image" && args[1] === "inspect") return { exitCode: 0 };
    if (args[0] === "context" && args[1] === "inspect") return { exitCode: 1 };
    if (args[0] === "container" && args[1] === "rm") return { exitCode: 0 };
    if (args[0] === "volume" && args[1] === "rm") return { exitCode: 0 };
    if (args[0] === "network" && args[1] === "inspect") return { exitCode: 1 };
    if (args[0] === "network" && args[1] === "create") return { exitCode: 0 };
    if (args[0] === "volume" && args[1] === "create") return { exitCode: 0 };
    if (args[0] === "create") {
      const name = containerNameFromCreateArgs(args);
      return { stdout: [fakeContainerId(name)] };
    }
    if (args[0] === "start") return { exitCode: 0 };
    if (args[0] === "restart") {
      const id = args[1] ?? "";
      if (opts.restartFails?.includes(id) === true) {
        return { exitCode: 1, stderr: [`Error: failed to restart ${id}`] };
      }
      return { exitCode: 0 };
    }
    if (args[0] === "exec" && args[1] === KONG_ID) {
      return opts.kongReloadFails === true
        ? { exitCode: 1, stderr: ["reload failed"] }
        : { exitCode: 0 };
    }
    if (args[0] === "container" && args[1] === "inspect") {
      const id = args[2] ?? "";
      if (id === KONG_ID) {
        if (opts.kongMissing === true)
          return { exitCode: 1, stderr: [`Error: No such container: ${id}`] };
        return { stdout: [opts.kongNotRunning === true ? STOPPED_STATE : HEALTHY_STATE] };
      }
      if (id === STORAGE_ID) {
        if (opts.storageMissing === true)
          return { exitCode: 1, stderr: [`Error: No such container: ${id}`] };
        // A present-but-unhealthy storage container's wait-then-timeout behavior (exact 30s
        // boundary) is covered by `await-storage-ready.unit.test.ts`'s fake-clock tests instead.
        return { stdout: [HEALTHY_STATE] };
      }
      if (opts.running === false)
        return { exitCode: 1, stderr: [`Error: No such container: ${id}`] };
      return { stdout: [HEALTHY_STATE] };
    }
    if (args[0] === "logs") return { exitCode: 0 };
    if (args[0] === "ps") return { stdout: [] };
    return { exitCode: 0 };
  };
}

const JsonFromString = Schema.fromJsonString(Schema.Unknown);

const alwaysReadyHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
  ),
);

/** Appends each gateway request to `timeline` (flagged when sent after `finished()`), answering PostgREST's readiness probe with `readyStatus`. */
function timelineHttpClientLayer(
  timeline: Array<string>,
  readyProbes: Array<{ readonly origin: string; readonly apikey: string }>,
  readyStatus: number,
  finished: () => boolean,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        const path = url.pathname;
        timeline.push(`${request.method} ${path}${finished() ? " after finish" : ""}`);
        if (path === POSTGREST_READY_PATH) {
          readyProbes.push({ origin: url.origin, apikey: request.headers["apikey"] ?? "" });
        }
        const status = path === POSTGREST_READY_PATH ? readyStatus : 200;
        return HttpClientResponse.fromWeb(request, new Response(null, { status }));
      }),
    ),
  );
}

/** Records every request the reset's bucket-seeding gateway client issues, responding 200 to all. */
function recordingStackStorageHttpClient() {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string;
  }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers["authorization"] ?? "",
      });
      const body = request.method === "GET" ? "[]" : JSON.stringify({ name: "bucket" });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
        ),
      );
    }),
  );
  return { layer, requests };
}

/** Like `recordingStackStorageHttpClient`, but a bucket-create POST fails with the given status. */
function recordingStackStorageHttpClientBucketCreateFails(status: number) {
  const requests: Array<{ readonly method: string; readonly url: string }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push({ method: request.method, url: request.url });
      if (request.method === "POST" && request.url.includes("/storage/v1/bucket")) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("server error", { status })),
        );
      }
      const body = request.method === "GET" ? "[]" : JSON.stringify({ name: "bucket" });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
        ),
      );
    }),
  );
  return { layer, requests };
}

/** Like `recordingStackStorageHttpClient`, but the bucket-list GET fails at the transport level. */
function recordingStackStorageHttpClientBucketListTransportFails() {
  const requests: Array<{ readonly method: string; readonly url: string }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push({ method: request.method, url: request.url });
      if (request.method === "GET" && request.url.includes("/storage/v1/bucket")) {
        return Effect.fail(transportFailure(request, "ECONNREFUSED"));
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ name: "bucket" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );
  return { layer, requests };
}

const RESET_STACK_ID = "c".repeat(64);
const RESET_JWT = "stack-jwt-secret-with-at-least-32-characters";
const RESET_STACK_CREDENTIALS: StackCredentials = {
  jwtSecret: RESET_JWT,
  postgresRootKey: "postgres-root-key",
  databasePassword: "postgres",
  publishableKey: "publishable-key",
  secretKey: "secret-key",
  anonKey: "anon-key",
  serviceRoleKey: generateLocalJwt(RESET_JWT, "service_role"),
  jwks: '{"keys":[]}',
  gotrueJwtKeys: "[]",
  remoteJwks: "[]",
  anonKeyIsOverride: false,
  serviceRoleKeyIsOverride: false,
};

type ResetServiceKind = "database" | "auth" | "storage" | "realtime" | "pooler";
type StackService = ServiceInstances[ResetServiceKind];

const serviceCreation = (
  service: ResetServiceKind,
  databaseUrl = "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
): Extract<ServiceCreation, { readonly service: ResetServiceKind }> => {
  switch (service) {
    case "database":
      return {
        service,
        pin: database15,
        config: {
          databasePassword: Redacted.make("postgres"),
          jwtSecret: Redacted.make(RESET_JWT),
          jwtExpiry: 3600,
        },
        endpoints: {},
      };
    case "auth":
      return {
        service,
        pin: selection.auth,
        config: { databaseUrl, jwtSecret: RESET_JWT },
        endpoints: {},
      };
    case "storage":
      return {
        service,
        pin: selection.storage,
        config: { databaseUrl, filePath: "/tmp/storage", jwtSecret: RESET_JWT },
        endpoints: {},
      };
    case "realtime":
      return {
        service,
        pin: selection.realtime,
        config: { databaseUrl, jwtSecret: RESET_JWT },
        endpoints: {},
      };
    case "pooler":
      return {
        service,
        pin: selection.pooler,
        config: { databaseUrl, jwtSecret: RESET_JWT },
        endpoints: {},
      };
  }
};

const stackService = (
  id: string,
  creation: Extract<ServiceCreation, { readonly service: ResetServiceKind }>,
  observation: Effect.Effect<Observation, StackError>,
  overrides: {
    readonly start?: Effect.Effect<void>;
    readonly ready?: Effect.Effect<void, StackError>;
    readonly stop?: Effect.Effect<void>;
    readonly resetData?: Effect.Effect<void>;
    readonly credentials?: Effect.Effect<Readonly<Record<string, string>>, StackError>;
  } = {},
): StackService => {
  const base = {
    id,
    start: overrides.start ?? Effect.void,
    ready: overrides.ready ?? Effect.void,
    stop: overrides.stop ?? Effect.void,
    restart: () => Effect.void,
    destroy: Effect.void,
    prepare: Effect.void,
    status: observation,
    followStatus: Stream.empty,
    readLogs: () => Stream.empty,
    credentials: () => Effect.succeed({}),
  } satisfies Omit<ServiceInstance, "service">;
  switch (creation.service) {
    case "database":
      return {
        ...base,
        service: "database",
        credentials: () =>
          overrides.credentials ??
          Effect.succeed({ databaseUrl: "postgresql://postgres:postgres@127.0.0.1:5432/postgres" }),
        saveSnapshot: () => Effect.die("unused"),
        restoreSnapshot: () => Effect.die("unused"),
        resetData: overrides.resetData ?? Effect.die("unused"),
      };
    case "auth":
      return { ...base, service: "auth" };
    case "storage":
      return { ...base, service: "storage" };
    case "realtime":
      return { ...base, service: "realtime" };
    case "pooler":
      return { ...base, service: "pooler" };
  }
};

function makeStackObservation(
  id: string,
  creation: Extract<ServiceCreation, { readonly service: ResetServiceKind }>,
  opts: {
    lifecycle?: "stopped" | "starting" | "running" | "stopping";
    health?: "starting" | "healthy" | "unhealthy";
    wakeEnabled?: boolean;
    endpoints?: ReadonlyArray<{
      name: string;
      protocol: "tcp" | "http";
      host: string;
      port: number;
    }>;
    error?: { readonly _tag: "ServiceError"; readonly operation: string; readonly message: string };
  } = {},
): Observation {
  return {
    id,
    endpoints: opts.endpoints ?? [],
    config: creation,
    lifecycle: opts.lifecycle ?? "stopped",
    health: opts.health,
    error: opts.error,
    exit: undefined,
    currentOperation: undefined,
    wakeEnabled: opts.wakeEnabled ?? false,
  };
}

function mockResetStackApi(opts: {
  readonly workdir: string;
  readonly ready: boolean;
  readonly storageReady?: boolean;
  /** Overrides the derived storage observation state (default: `ready` when `storageReady`, else `stopped`). */
  readonly storageState?:
    | "ready"
    | "dormant"
    | "starting"
    | "stopping"
    | "stopped"
    | "failed"
    | "disabled";
  readonly storageError?: string;
  readonly apiEndpoint?: { readonly url: string; readonly port: number };
  /** Models the `db start` overlay, whose composition holds only the database. */
  readonly postgresOnly?: boolean;
  /** Makes the database address unavailable once the reset has started it again. */
  readonly unavailableAfterReset?: boolean;
  /** Fails every database status read, as an unreachable or mismatched owner does. */
  readonly statusFailure?: StackError;
  /** Changes database status reads once the reset has started the database again, as a concurrent stop or a crash does. */
  readonly statusAfterReset?: "owner-unavailable" | "stopped";
  /** Fails every composition start. */
  readonly compositionStartFailure?: StackError;
  /** Fails every database readiness wait. */
  readonly readyFailure?: StackError;
}) {
  let resetCalls = 0;
  let stopCalls = 0;
  let startCalls = 0;
  const compositionCalls: Array<"stop" | "start"> = [];
  let databaseRunning = opts.ready;
  const database = serviceCreation("database");
  const storage = serviceCreation("storage");
  const auth = serviceCreation("auth");
  const realtime = serviceCreation("realtime");
  const pooler = serviceCreation("pooler");
  const endpoint =
    opts.apiEndpoint === undefined
      ? []
      : [
          {
            name: "http",
            protocol: "http" as const,
            host: "127.0.0.1",
            port: opts.apiEndpoint.port,
          },
        ];
  const storageState = opts.storageState ?? (opts.storageReady === true ? "ready" : "stopped");
  const storageMember =
    storageState === "disabled"
      ? undefined
      : stackService(
          STORAGE_ID,
          storage,
          Effect.succeed(
            makeStackObservation(STORAGE_ID, storage, {
              lifecycle:
                storageState === "dormant"
                  ? "stopped"
                  : storageState === "stopping"
                    ? "stopping"
                    : storageState === "failed"
                      ? "running"
                      : storageState === "starting"
                        ? "running"
                        : storageState === "ready"
                          ? "running"
                          : "stopped",
              health:
                storageState === "ready"
                  ? "healthy"
                  : storageState === "starting"
                    ? "starting"
                    : storageState === "failed"
                      ? "unhealthy"
                      : undefined,
              wakeEnabled:
                storageState === "dormant" ||
                storageState === "starting" ||
                storageState === "stopping",
              endpoints: endpoint,
              ...(opts.storageError === undefined
                ? {}
                : {
                    error: {
                      _tag: "ServiceError" as const,
                      operation: "start",
                      message: opts.storageError,
                    },
                  }),
            }),
          ),
        );
  const dbStatus =
    opts.statusFailure === undefined
      ? Effect.suspend(() => {
          if (opts.statusAfterReset === "owner-unavailable" && resetCalls > 0)
            return Effect.fail(
              new StackError({
                operation: "status",
                message: "owner unavailable",
                reason: "owner-unavailable",
              }),
            );
          const running =
            databaseRunning && !(opts.statusAfterReset === "stopped" && resetCalls > 0);
          return Effect.succeed(
            makeStackObservation(DB_ID, database, {
              lifecycle: running ? "running" : "stopped",
              health: running ? "healthy" : undefined,
              endpoints: [{ name: "sql", protocol: "tcp", host: "127.0.0.1", port: 54329 }],
            }),
          );
        })
      : Effect.fail(opts.statusFailure);
  const db = stackService(DB_ID, database, dbStatus, {
    resetData: Effect.suspend(() =>
      databaseRunning
        ? Effect.die("database reset while running")
        : Effect.sync(() => {
            resetCalls++;
          }),
    ),
    start: Effect.sync(() => {
      databaseRunning = true;
      startCalls++;
    }),
    ready: opts.readyFailure === undefined ? Effect.void : Effect.fail(opts.readyFailure),
    ...(opts.unavailableAfterReset === true
      ? {
          credentials: Effect.fail(
            new StackError({ operation: "credentials", message: "owner unavailable" }),
          ),
        }
      : {}),
  });
  const composed: Array<StackService> = [
    db,
    stackService(
      "supabase_auth_test",
      auth,
      Effect.succeed(makeStackObservation("supabase_auth_test", auth)),
    ),
    ...(storageMember === undefined ? [] : [storageMember]),
    stackService(
      "supabase_realtime_test",
      realtime,
      Effect.succeed(makeStackObservation("supabase_realtime_test", realtime)),
    ),
    stackService(
      "supabase_pooler_test",
      pooler,
      Effect.succeed(makeStackObservation("supabase_pooler_test", pooler)),
    ),
  ];
  const members = opts.postgresOnly === true ? [db] : composed;
  const stack: Stack = {
    id: RESET_STACK_ID,
    services: {
      create: () => Effect.die("unused"),
      get: (id) => {
        const found = members.find((member) => member.id === id);
        return found === undefined ? Effect.die(`missing service ${id}`) : Effect.succeed(found);
      },
      list: Effect.succeed(members),
    },
    listenAddress: { get: Effect.succeed("127.0.0.1" as const) },
    apiTls: { get: Effect.undefined },
    credentials: { get: Effect.succeed(RESET_STACK_CREDENTIALS) },
    composition: {
      plan: () => Effect.succeed([]),
      describe: Effect.succeed({
        members: members.map(({ id }, index) => ({
          id,
          activation: index === 0 ? ("eager" as const) : ("lazy" as const),
        })),
        dependencies: [],
      }),
      supabase: () => Effect.die("unused"),
      configure: () => Effect.die("unused"),
      stop: Effect.sync(() => {
        stopCalls++;
        compositionCalls.push("stop");
        databaseRunning = false;
        return members.map((member) =>
          makeStackObservation(member.id, serviceCreation(member.service), {
            lifecycle: "stopped",
          }),
        );
      }),
      start:
        opts.compositionStartFailure === undefined
          ? Effect.sync(() => {
              startCalls++;
              compositionCalls.push("start");
              databaseRunning = true;
              return members.map((member) =>
                makeStackObservation(member.id, serviceCreation(member.service), {
                  lifecycle: "running",
                  health: "healthy",
                }),
              );
            })
          : Effect.fail(opts.compositionStartFailure),
      restart: Effect.die("unused"),
    },
    startupEndpointChanges: Effect.die("unused"),
    stop: Effect.die("unused"),
    destroy: Effect.die("unused"),
    gateway: unusedGateway,
    commands: { run: () => Effect.die("unused") },
  };
  return {
    layer: Layer.succeed(StackApi, {
      create: () => Effect.die("unused"),
      discover: () => Effect.die("unused"),
      find: () =>
        Effect.succeedSome({
          definition: {
            id: RESET_STACK_ID,
            identity: { projectRoot: opts.workdir, branchContext: "main", stackName: "default" },
            runtime: "native" as const,
            instances: members.map((member) => ({
              id: member.id,
              creation: { service: "mail" as const, pin: selection.mail, config: {} },
            })),
            lifetime: "detached" as const,
            composition: { members: [], dependencies: [] },
          },
          host: undefined,
        }),
      findDeleted: () => Effect.die("unused"),
      open: () => Effect.succeed(stack),
    }),
    get resetCalls() {
      return resetCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    get startCalls() {
      return startCalls;
    },
    get compositionCalls() {
      return compositionCalls;
    },
  };
}

function setup(
  workdir: string,
  opts: {
    toml?: string;
    files?: Readonly<Record<string, string>>;
    format?: OutputFormat;
    confirm?: ReadonlyArray<boolean>;
    args?: ReadonlyArray<string>;
    isLocal?: boolean;
    ref?: string;
    experimental?: boolean;
    /** `--debug`. Defaults to `false`. */
    debug?: boolean;
    remoteSeeds?: Readonly<Record<string, string>>;
    execFailsOn?: string;
    execFailsMessage?: string;
    neverConnectable?: boolean;
    yes?: boolean;
    interactive?: boolean;
    noSeed?: boolean;
    sqlPaths?: ReadonlyArray<string>;
    env?: Readonly<Record<string, string>>;
    omitRef?: boolean;
    resolveFails?: boolean;
    // Local-reset-only knobs.
    route?: (args: ReadonlyArray<string>) => RouteResult;
    routeOpts?: DefaultRouteOpts;
    /**
     * Storage-gateway routes (method + URL substring → JSON body) for the bucket-seed step;
     * replaces the always-200 HTTP client with a recording one, 404 on no match.
     */
    storageRoutes?: ReadonlyArray<{
      readonly method: string;
      readonly match: string;
      readonly status?: number;
      readonly body?: unknown;
    }>;
    /** Piped (non-TTY) stdin content, one line consumed per confirmation prompt. */
    pipedStdin?: string;
    /** Whether stdin is a TTY. Defaults to `true`. */
    stdinIsTty?: boolean;
    replicationSlotCounts?: ReadonlyArray<number>;
    replicationSlotQueryFails?: boolean;
    failStatement?: {
      readonly sql: string;
      readonly code?: string;
      readonly message: string;
      readonly hint?: string;
    };
    failStatements?: ReadonlyArray<{
      readonly sql: string;
      readonly code?: string;
      readonly message: string;
      readonly hint?: string;
    }>;
    // Simulates an unlinked workdir: the project-ref resolver fails with `ProjectRefNotLinkedError`
    // absent an explicit `--remote=<ref>`, instead of falling back to `opts.ref`.
    linkedFails?: boolean;
    stackBackend?: boolean;
    /** `--stack`. */
    stack?: string;
    stackDatabaseReady?: boolean;
    stackStorageReady?: boolean;
    stackStorageState?:
      | "ready"
      | "dormant"
      | "starting"
      | "stopping"
      | "stopped"
      | "failed"
      | "disabled";
    stackStorageError?: string;
    stackApiEndpoint?: { readonly url: string; readonly port: number };
    stackPostgresOnly?: boolean;
    stackUnavailableAfterReset?: boolean;
    stackStatusFailure?: StackError;
    stackStatusAfterReset?: "owner-unavailable" | "stopped";
    stackCompositionStartFailure?: StackError;
    stackReadyFailure?: StackError;
    /** Runs after each stack catalog apply is recorded. */
    stackCatalogApply?: Effect.Effect<void>;
    httpClient?: Layer.Layer<HttpClient.HttpClient>;
    /** Runs the real `DbConfigResolver` and linked-project cache against `workdir`. */
    realLayers?: boolean;
  },
) {
  const workdirLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      if (opts.toml !== undefined) {
        yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
        yield* fs.writeFileString(path.join(workdir, "supabase", "config.toml"), opts.toml);
      }
      for (const [rel, content] of Object.entries(opts.files ?? {})) {
        const abs = path.join(workdir, rel);
        yield* fs.makeDirectory(path.dirname(abs), { recursive: true });
        yield* fs.writeFileString(abs, content);
      }
    }),
  ).pipe(Layer.provide([Platform.layer, Platform.cryptoLayer]));

  const out = mockOutput({
    format: opts.format ?? "text",
    interactive: opts.interactive,
    promptConfirmResponses: opts.confirm,
  });
  const conn = mockConnection(opts);
  const telemetry = mockTelemetryStateTracked();
  const linkedCache = mockLinkedProjectCacheTracked();
  // The local-reset bucket-seed core statically requires the (lazy) Management-API factory,
  // though a local reset never invokes it.
  const platformApi = mockCommandPlatformApiService({});
  const resolver = mockResolver({
    isLocal: opts.isLocal ?? false,
    ref: opts.ref ?? VALID_REF,
    omitRef: opts.omitRef,
    resolveFails: opts.resolveFails,
  });
  const route = opts.route ?? defaultLocalResetRoute(opts.routeOpts);
  const child = mockContainerCliSpawner(route);
  const stackApi = mockResetStackApi({
    workdir,
    ready: opts.stackDatabaseReady !== false,
    storageReady: opts.stackStorageReady,
    storageState: opts.stackStorageState,
    storageError: opts.stackStorageError,
    apiEndpoint: opts.stackApiEndpoint,
    postgresOnly: opts.stackPostgresOnly,
    unavailableAfterReset: opts.stackUnavailableAfterReset,
    statusFailure: opts.stackStatusFailure,
    statusAfterReset: opts.stackStatusAfterReset,
    compositionStartFailure: opts.stackCompositionStartFailure,
    readyFailure: opts.stackReadyFailure,
  });
  const catalog =
    opts.stackBackend === true
      ? (() => {
          const applied: Array<StackCatalogSetupInput> = [];
          return {
            layer: Layer.succeed(StackCatalogSetup, {
              apply: (input) =>
                Effect.sync(() => void applied.push(input)).pipe(
                  Effect.andThen(opts.stackCatalogApply ?? Effect.void),
                ),
            }),
            applied,
          };
        })()
      : undefined;
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const storageRoutes = opts.storageRoutes;
  const httpLayer =
    storageRoutes === undefined
      ? alwaysReadyHttpClientLayer
      : Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            if (request.url.endsWith(POSTGREST_READY_PATH)) {
              return Effect.succeed(jsonResponse(request, 200, {}));
            }
            const reqBody = request.body;
            const body =
              reqBody instanceof HttpBody.Uint8Array
                ? Option.getOrUndefined(
                    Schema.decodeOption(JsonFromString)(new TextDecoder().decode(reqBody.body)),
                  )
                : undefined;
            requests.push({ method: request.method, url: request.url, body });
            const matched = storageRoutes.find(
              (r) => r.method === request.method && request.url.includes(r.match),
            );
            return matched === undefined
              ? Effect.succeed(jsonResponse(request, 404, { message: "no mock route" }))
              : Effect.succeed(jsonResponse(request, matched.status ?? 200, matched.body ?? {}));
          }),
        );
  const projectHttp = recordingProjectHttpClient(VALID_REF);
  const recorder = recordingFileSystem();
  const seedFlagInputs = [
    ...(opts.noSeed === true ? [flagInput("db.seed.enabled", "no-seed", false)] : []),
    ...(opts.sqlPaths === undefined
      ? []
      : [
          flagInput("db.seed.sql_paths", "sql-paths", opts.sqlPaths),
          flagInput("db.seed.enabled", "sql-paths", true),
        ]),
  ];
  const layer = Layer.mergeAll(
    out.layer,
    configValuesLayer({ output: out.layer, flags: seedFlagInputs, env: opts.env }),
    conn.layer,
    opts.realLayers === true
      ? realDbConfigResolver({
          workdir,
          dbConnection: conn.layer,
          env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        })
      : resolver.layer,
    mockCommandSettings({ workdir, ...(opts.stack === undefined ? {} : { stack: opts.stack }) }),
    Platform.layer,
    Platform.cryptoLayer,
    recorder.layer,
    child.layer,
    mockLocalDockerEngineUnavailableLayer,
    mockRuntimeInfo({ platform: "linux" }),
    mockProcessControl().layer,
    opts.httpClient ?? httpLayer,
    dockerRunLayer.pipe(Layer.provide(child.layer), Layer.provide(mockProcessControl().layer)),
    Layer.succeed(NetworkIdFlag, Option.none()),
    // Default: a TTY whose remote-reset confirmation is answered through mockOutput's
    // `promptConfirmResponses` (the clack path); `stdinIsTty: false` + `pipedStdin` model a
    // real pipe for the non-interactive bucket-seed prompts instead.
    mockTty({ stdinIsTty: opts.stdinIsTty ?? true }),
    mockStdin(opts.stdinIsTty ?? true, opts.pipedStdin),
    Layer.succeed(ProjectRefResolver, {
      resolve: () => Effect.die("resolve is not used by this test"),
      resolveForLink: () => Effect.succeed(opts.ref ?? VALID_REF),
      resolveRef: (flagValue: Option.Option<string>) =>
        Option.isSome(flagValue) && flagValue.value.length > 0
          ? Effect.succeed({ ref: flagValue.value, source: "flag", matchesLinkedRef: false })
          : opts.linkedFails === true
            ? Effect.fail(new ProjectRefNotLinkedError({ message: PROJECT_NOT_LINKED_MESSAGE }))
            : Effect.succeed({
                ref: opts.ref ?? VALID_REF,
                source: "file",
                matchesLinkedRef: true,
              }),
      resolveOptional: () => Effect.succeedSome(opts.ref ?? VALID_REF),
      promptProjectRef: () => Effect.succeed(opts.ref ?? VALID_REF),
    }),
    Layer.succeed(CommandPlatformApiFactory, {
      make: CommandPlatformApi.pipe(Effect.provide(platformApi.layer)),
    }),
    Layer.succeed(CliArgs, { args: opts.args ?? ["db", "reset", "--remote"] }),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(OutputFlag, Option.none()),
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "no" }),
    Layer.succeed(DnsResolverFlag, "native"),
    Layer.succeed(ExperimentalFlag, opts.experimental ?? false),
    Layer.succeed(DebugFlag, opts.debug ?? false),
    telemetry.layer,
    opts.realLayers === true
      ? realLinkedProjectCache({
          httpClient: projectHttp.layer,
          cliSettings: mockCommandSettings({ workdir }),
        })
      : linkedCache.layer,
    ...(opts.stackBackend === true && catalog !== undefined
      ? [stackBackendLayer("stack"), projectStateModeLayer("stack"), stackApi.layer, catalog.layer]
      : []),
  ).pipe(Layer.provide(workdirLayer));
  return {
    layer,
    out,
    conn,
    telemetry,
    linkedCache,
    resolver,
    child,
    stackApi,
    catalogApplied: catalog?.applied ?? [],
    requests,
    projectHttp,
    platformApi,
    accessed: recorder.accessed,
  };
}

const migrationFile = (version: string, body = "create table t ();") => ({
  [`supabase/migrations/${version}_test.sql`]: body,
});

const FAST_HEALTH_TOML = '[db]\nhealth_timeout = "1s"\n';

describe("db reset", () => {
  const tmp = useTempWorkdir("supabase-db-reset-");

  /* Records PostgREST's restart (after the seed or not), Kong reloads and gateway requests. */
  function postgrestScenario(opts: {
    readonly toml?: string;
    readonly readyStatus?: number;
    readonly restInspectError?: string;
    readonly kongReloadFailsAfterRest?: boolean;
  }) {
    const timeline: Array<string> = [];
    const readyProbes: Array<{ readonly origin: string; readonly apikey: string }> = [];
    let seeded = (): boolean => false;
    let finished = (): boolean => false;
    const base = defaultLocalResetRoute();
    const ctx = setup(tmp.current, {
      toml: opts.toml ?? 'project_id = "test"\n',
      files: {
        ...migrationFile("20240101000000", "create table rest_seed_marker (id integer);"),
        "supabase/seed.sql": "insert into rest_seed_marker values (1);",
      },
      args: ["db", "reset"],
      isLocal: true,
      httpClient: timelineHttpClientLayer(timeline, readyProbes, opts.readyStatus ?? 200, () =>
        finished(),
      ),
      route: (args) => {
        if (args[0] === "restart" && args[1] === REST_ID) {
          timeline.push(seeded() ? "restart rest after seed" : "restart rest before seed");
        }
        if (args[0] === "exec" && args[1] === KONG_ID) {
          timeline.push("reload kong");
          if (
            opts.kongReloadFailsAfterRest === true &&
            timeline.includes("restart rest after seed")
          ) {
            return { exitCode: 1, stderr: ["reload failed"] };
          }
        }
        if (
          opts.restInspectError !== undefined &&
          args[0] === "container" &&
          args[1] === "inspect" &&
          args[2] === REST_ID
        ) {
          return { exitCode: 1, stderr: [opts.restInspectError] };
        }
        return base(args);
      },
    });
    seeded = () => ctx.conn.execs.some((sql) => sql.includes("insert into rest_seed_marker"));
    finished = () => ctx.out.stderrText.includes("Finished supabase db reset");
    return { ...ctx, timeline, readyProbes };
  }

  describe("local reset", () => {
    it.effect("recreates the container, waits healthy, and runs the setup pipeline", () => {
      const { layer, out, child, telemetry } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
      });
      return withEnvVar(
        "GITHUB_HEAD_REF",
        undefined,
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("Resetting local database...");
          expect(out.stderrText).toContain("Recreating database...\n");
          expect(removedContainers(child.spawned)).toContain(DB_ID);
          expect(removedVolumes(child.spawned)).toContain(DB_ID);
          expect(createArgs(child.spawned)).not.toBeUndefined();
          // Default config: realtime, storage, and auth are all enabled.
          expect(dbSetupJobCalls(child.spawned)).toHaveLength(3);
          expect(out.stderrText).toContain("Restarting containers...\n");
          // Satellite restarts (storage/auth/realtime/pooler); Kong reloads after them and again
          // after PostgREST's restart.
          expect(restartedContainers(child.spawned)).toEqual(
            expect.arrayContaining([
              "supabase_storage_test",
              "supabase_auth_test",
              "supabase_realtime_test",
              "supabase_pooler_test",
            ]),
          );
          expect(kongReloadCalls(child.spawned)).toHaveLength(2);
          // The temp workdir sits outside any git checkout, so the branch is unknown and
          // the "Finished" line omits the clause instead of falsely claiming "main".
          expect(out.stderrText).toContain("Finished supabase db reset.\n");
          // Confirms the single `Effect.ensuring` finalizer still fires exactly once.
          expect(telemetry.flushCount).toBe(1);
        }),
      );
    });

    it.effect("emits the health-start flags on a supported engine", () => {
      const base = defaultLocalResetRoute();
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        route: (args) => (args[0] === "version" ? { stdout: ["1.44 1.44 1.56"] } : base(args)),
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(createArgs(child.spawned)).toContain("--health-start-interval");
      });
    });

    const networkAfterReset = (dbNetworks: ReadonlyArray<string>) => {
      const base = defaultLocalResetRoute();
      const networks = Object.fromEntries(dbNetworks.map((name) => [name, {}]));
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        /* The running probe is the bare inspect; the health wait's inspect carries `--format`. */
        route: (args) =>
          args[0] === "container" && args[1] === "inspect" && args[2] === DB_ID && args.length === 3
            ? { stdout: [JSON.stringify([{ NetworkSettings: { Networks: networks } }])] }
            : base(args),
      });
      return withEnvVar(
        "SUPABASE_NETWORK_ID",
        undefined,
        dbReset(DEFAULT_FLAGS).pipe(
          Effect.provide(layer),
          Effect.map(() => {
            const networkOf = (args: ReadonlyArray<string>) => args[args.indexOf("--network") + 1];
            const network = networkOf(createArgs(child.spawned) ?? []);
            expect(dbSetupJobCalls(child.spawned).map((job) => networkOf(job.args))).toEqual([
              network,
              network,
              network,
            ]);
            return network;
          }),
        ),
      );
    };

    it.effect("recreates the database on its container's network", () =>
      Effect.gen(function* () {
        expect(yield* networkAfterReset(["local-net"])).toBe("local-net");
      }),
    );

    it.effect(
      "recreates on the generated network when the running database's network is ambiguous",
      () =>
        Effect.gen(function* () {
          expect(yield* networkAfterReset(["local-net", "other-net"])).toBe(
            "supabase_network_test",
          );
        }),
    );

    it.effect(
      "recreates when Docker cannot exec the database's health check but it accepts connections",
      () => {
        const base = defaultLocalResetRoute();
        const { layer, out, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset", "--local"],
          isLocal: true,
          route: (args) =>
            args[0] === "container" && args[1] === "inspect" && args[2] === DB_ID
              ? { stdout: [EXEC_FAILED_STATE] }
              : base(args),
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));

          expect(dbSetupJobCalls(child.spawned)).toHaveLength(3);
          expect(out.stderrText).toContain("Finished supabase db reset.\n");
        });
      },
    );

    it.effect(
      "passes the resolved --version through to the setup pipeline's seed/migrate step",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          files: {
            ...migrationFile("20240101000000", "create table version_one_marker ();"),
            ...migrationFile("20240202000000", "create table version_two_marker ();"),
          },
          args: ["db", "reset"],
          isLocal: true,
        });
        return Effect.gen(function* () {
          yield* dbReset({
            ...DEFAULT_FLAGS,
            version: Option.some("20240101000000"),
          }).pipe(Effect.provide(layer));
          expect(conn.execs.some((sql) => sql.includes("create table version_one_marker ()"))).toBe(
            true,
          );
          expect(conn.execs.some((sql) => sql.includes("create table version_two_marker ()"))).toBe(
            false,
          );
        });
      },
    );

    it.effect("reapplies migrations and seeds after a default local reset", () => {
      const { layer, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: {
          ...migrationFile("20240101000000", "create table pg15_marker ();"),
          "supabase/seed.sql": "insert into pg15_seed_marker values (1);",
        },
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(conn.execs.some((sql) => sql.includes("create table pg15_marker ()"))).toBe(true);
        expect(
          conn.execs.some((sql) => sql.includes("insert into pg15_seed_marker values (1)")),
        ).toBe(true);
      });
    });

    it.effect("skips seeding with --no-seed on a local reset", () => {
      const { layer, conn } = setup(tmp.current, {
        noSeed: true,
        toml: 'project_id = "test"\n',
        files: { "supabase/seed.sql": "insert into t values (1);" },
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, noSeed: Option.some(true) }).pipe(Effect.provide(layer));
        expect(conn.execs.some((sql) => sql.includes("insert into t values (1)"))).toBe(false);
      });
    });

    it.effect(
      "seeds on a local reset when SUPABASE_DB_SEED_ENABLED beats a disabled config",
      () => {
        const { layer, conn } = setup(tmp.current, {
          env: { SUPABASE_DB_SEED_ENABLED: "true" },
          toml: 'project_id = "test"\n\n[db.seed]\nenabled = false\n',
          files: { "supabase/seed.sql": "insert into t values (3);" },
          args: ["db", "reset"],
          isLocal: true,
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(conn.execs.some((sql) => sql.includes("insert into t values (3)"))).toBe(true);
        });
      },
    );

    it.effect("skips seeding on a local reset when SUPABASE_DB_SEED_ENABLED is false", () => {
      const { layer, conn } = setup(tmp.current, {
        env: { SUPABASE_DB_SEED_ENABLED: "false" },
        toml: 'project_id = "test"\n',
        files: { "supabase/seed.sql": "insert into t values (4);" },
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(conn.execs.some((sql) => sql.includes("insert into t values (4)"))).toBe(false);
      });
    });

    it.effect("lets --sql-paths beat SUPABASE_DB_SEED_ENABLED=false on a local reset", () => {
      const { layer, conn } = setup(tmp.current, {
        env: { SUPABASE_DB_SEED_ENABLED: "false" },
        sqlPaths: ["custom-seed.sql"],
        toml: 'project_id = "test"\n',
        files: { "supabase/custom-seed.sql": "insert into t values (5);" },
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          sqlPaths: Option.some(["custom-seed.sql"]),
        }).pipe(Effect.provide(layer));
        expect(conn.execs.some((sql) => sql.includes("insert into t values (5)"))).toBe(true);
      });
    });

    it.effect("seeds from --sql-paths overriding config on a local reset", () => {
      const { layer, conn } = setup(tmp.current, {
        sqlPaths: ["custom-seed.sql"],
        toml: 'project_id = "test"\n\n[db.seed]\nenabled = false\n',
        files: { "supabase/custom-seed.sql": "insert into t values (2);" },
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          sqlPaths: Option.some(["custom-seed.sql"]),
        }).pipe(Effect.provide(layer));
        expect(conn.execs.some((sql) => sql.includes("insert into t values (2)"))).toBe(true);
      });
    });

    it.effect(
      "fails a local reset when the database is not running, before any recreate work",
      () => {
        const { layer, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset"],
          isLocal: true,
          routeOpts: { running: false },
        });
        return Effect.gen(function* () {
          const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
          expect(error).toMatchObject({
            _tag: "ResetLocalDbNotRunningError",
            message: "The local stack is not running.",
            suggestion: `Run \`supabase start\` in ${tmp.current}.`,
          });
          expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "rm")).toBe(
            false,
          );
        });
      },
    );

    it.effect(
      "refuses a local reset from the direct Engine answer without touching the container CLI",
      () => {
        const { layer, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset"],
          isLocal: true,
          routeOpts: { running: true },
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(
            Effect.provide(
              Layer.merge(
                layer,
                Layer.succeed(LocalDockerEngine, {
                  inspectContainer: () => Effect.succeedSome({ exists: false }),
                }),
              ),
            ),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("is not running.");
          expect(
            child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "inspect"),
          ).toBe(false);
        });
      },
    );

    it.effect("resets the stack database without Compose volume recreate", () => {
      const { layer, child, stackApi, catalogApplied, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(stackApi.resetCalls).toBe(1);
        expect(stackApi.stopCalls).toBe(1);
        expect(stackApi.startCalls).toBe(2);
        expect(catalogApplied[0]?.target.databaseServices).toEqual(["auth", "storage", "realtime"]);
        expect(catalogApplied[0]?.target).not.toHaveProperty("jwtSecret");
        expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "rm")).toBe(
          false,
        );
        // No `[storage.buckets]`/`[storage.vector.buckets]` configured, so there is nothing to
        // skip even though this fixture's storage capability defaults to "stopped".
        expect(out.stderrText).not.toContain("skipped seeding storage buckets");
      });
    });

    it.effect("a stack reset never reads or writes supabase/.temp", () => {
      const { layer, accessed } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
      });
      return Effect.gen(function* () {
        yield* seedLegacyStateDecoys(tmp.current);
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(accessed.some((entry) => entry.endsWith("supabase.lock"))).toBe(true);
        expect(legacyStateAccesses(accessed)).toEqual([]);
      });
    });

    it.effect("runs the catalog one-shots of a postgres-only stack on the lock's pins", () => {
      const toml = 'project_id = "test"\n';
      const lockedAuth = unbundled(selection.auth);
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(path.join(tmp.current, "supabase", "config.toml"), toml);
        yield* seedLock(tmp.current, (services) => ({
          ...services,
          auth: { ...services.auth, resolved: lockedAuth },
        })).pipe(
          Effect.provide(
            Layer.mergeAll(
              runtimeInfoLayer,
              mockCommandSettings({ workdir: tmp.current, supabaseHome: tmp.current }),
            ),
          ),
        );
        const { layer, catalogApplied } = setup(tmp.current, {
          toml,
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackPostgresOnly: true,
        });

        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));

        expect(catalogApplied[0]?.target.selection.auth).toEqual(lockedAuth);
      }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect(
      "tells a stale lock to run supabase start and classifies it as user-actionable",
      () => {
        const toml = 'project_id = "test"\n';
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(path.join(tmp.current, "supabase", "config.toml"), toml);
          yield* seedLock(tmp.current, (services) => ({
            ...services,
            rest: { ...services.rest, specifier: "v99.0.0" },
          })).pipe(
            Effect.provide(
              Layer.mergeAll(
                runtimeInfoLayer,
                mockCommandSettings({ workdir: tmp.current, supabaseHome: tmp.current }),
              ),
            ),
          );
          const { layer } = setup(tmp.current, {
            toml,
            args: ["db", "reset"],
            isLocal: true,
            stackBackend: true,
          });

          const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            message: expect.stringContaining(
              "rest (specifier linked ≠ locked v99.0.0); run supabase start to refresh it",
            ),
          });
          expect(error.message).not.toContain("commit");
          expect(classifyCliErrorActionability(error)).toMatchObject({
            error_kind: "user_actionable",
            suggested_command: "supabase start",
            error_fingerprint: "tag:ResetLocalDbFailedError:conflict",
          });
        }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect("preserves the existing stack composition while rebuilding the database", () => {
      const { layer, catalogApplied } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(catalogApplied[0]?.target.databaseServices).toEqual(["auth", "storage", "realtime"]);
      });
    });

    it.effect("keeps a service excluded from the saved stack out of schema provisioning", () => {
      const { layer, catalogApplied } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackStorageState: "disabled",
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(catalogApplied[0]?.target.databaseServices).toEqual(["auth", "realtime"]);
      });
    });

    it.effect("provisions configured service schemas for a postgres-only stack", () => {
      const { layer, catalogApplied } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackPostgresOnly: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(catalogApplied[0]?.target.databaseServices).toEqual(["auth", "realtime", "storage"]);
      });
    });

    it.effect("skips schemas for services disabled in config on a postgres-only stack", () => {
      const { layer, catalogApplied } = setup(tmp.current, {
        toml: 'project_id = "test"\n[storage]\nenabled = false\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackPostgresOnly: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(catalogApplied[0]?.target.databaseServices).toEqual(["auth", "realtime"]);
      });
    });

    it.effect("resumes the stopped services after a migration failure", () => {
      const { layer, out, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: { ...migrationFile("20240101000000", "create table stack_reset_failure ();") },
        execFailsOn: "create table stack_reset_failure",
        execFailsMessage: "migration rejected",
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("migration rejected");
        }
        expect(stackApi.compositionCalls).toEqual(["stop", "start"]);
        expect(out.stderrText).toContain("Resuming local stack services...\n");
        expect(out.stderrText).not.toContain("left stopped");
      });
    });

    it.effect("warns and keeps the migration failure when resuming the services fails", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: { ...migrationFile("20240101000000", "create table stack_reset_failure ();") },
        execFailsOn: "create table stack_reset_failure",
        execFailsMessage: "migration rejected",
        args: ["db", "reset", "--stack", "feature"],
        isLocal: true,
        stackBackend: true,
        stack: "feature",
        stackCompositionStartFailure: new StackError({
          operation: "start",
          message: "start rejected",
          outcomes: [{ id: "supabase_auth_test", succeeded: false, error: "auth exited" }],
        }),
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("migration rejected");
        }
        expect(out.stderrText).toContain(
          "WARNING: local stack services were left stopped: start rejected\nsupabase_auth_test: auth exited\nRun supabase stack restart --stack feature, then run supabase db reset --stack feature again to recover the stack.\n",
        );
      });
    });

    it.effect("leaves the services stopped when the stack is stopped during a failed reset", () => {
      const { layer, out, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: { ...migrationFile("20240101000000", "create table stack_reset_failure ();") },
        execFailsOn: "create table stack_reset_failure",
        execFailsMessage: "migration rejected",
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackStatusAfterReset: "owner-unavailable",
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("migration rejected");
        }
        expect(stackApi.compositionCalls).toEqual(["stop"]);
        expect(out.stderrText).not.toContain("WARNING");
      });
    });

    it.effect("warns when the database is stopped during a failed reset", () => {
      const { layer, out, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: { ...migrationFile("20240101000000", "create table stack_reset_failure ();") },
        execFailsOn: "create table stack_reset_failure",
        execFailsMessage: "migration rejected",
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackStatusAfterReset: "stopped",
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("migration rejected");
        }
        expect(stackApi.compositionCalls).toEqual(["stop"]);
        expect(out.stderrText).toContain(
          "WARNING: local stack services were left stopped: the local database is stopped\nRun supabase stack restart, then run supabase db reset again to recover the stack.\n",
        );
      });
    });

    it.effect("warns and keeps the failure when the database never becomes ready", () => {
      const { layer, out, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackReadyFailure: new StackError({ operation: "ready", message: "ready timed out" }),
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "failed to ready local database: ready timed out",
          );
        }
        expect(stackApi.compositionCalls).toEqual(["stop"]);
        expect(out.stderrText).toContain(
          "WARNING: local stack services were left stopped: the database reset did not finish\nRun supabase stack restart, then run supabase db reset again to recover the stack.\n",
        );
      });
    });

    it.effect("stays silent when the stack is stopped before the database becomes ready", () => {
      const { layer, out, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackReadyFailure: new StackError({ operation: "ready", message: "ready timed out" }),
        stackStatusAfterReset: "owner-unavailable",
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "failed to ready local database: ready timed out",
          );
        }
        expect(stackApi.compositionCalls).toEqual(["stop"]);
        expect(out.stderrText).not.toContain("WARNING");
      });
    });

    it.effect(
      "resumes the stopped services when the reset is interrupted while setting up the database",
      () =>
        Effect.gen(function* () {
          const applying = yield* Deferred.make<void>();
          const { layer, stackApi } = setup(tmp.current, {
            toml: 'project_id = "test"\n',
            args: ["db", "reset"],
            isLocal: true,
            stackBackend: true,
            stackCatalogApply: Deferred.succeed(applying, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
          });
          const fiber = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.forkChild);
          yield* Deferred.await(applying);
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);

          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(stackApi.compositionCalls).toEqual(["stop", "start"]);
        }),
    );

    it.effect("seeds stack buckets through the stack API listener with stack JWTs", () => {
      const requests: Array<{ readonly url: string; readonly authorization: string }> = [];
      const { layer } = setup(tmp.current, {
        toml: [
          'project_id = "test"',
          "[api]",
          "port = 54321",
          "[storage.buckets.dogfood]",
          "public = true",
          "[auth]",
          'jwt_secret = "super-secret-jwt-token-with-at-least-32-characters-long"',
        ].join("\n"),
        args: ["db", "reset"],
        isLocal: true,
        yes: true,
        stackBackend: true,
        stackStorageReady: true,
        stackApiEndpoint: { url: "http://127.0.0.1:55421", port: 55421 },
        httpClient: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push({
              url: request.url,
              authorization: request.headers["authorization"] ?? "",
            });
            const body = request.method === "GET" ? "[]" : JSON.stringify({ name: "dogfood" });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(body, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }),
        ),
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(requests.some((request) => request.url.includes("127.0.0.1:55421/storage/v1"))).toBe(
          true,
        );
        expect(requests.some((request) => request.url.includes("127.0.0.1:54321"))).toBe(false);
        expect(
          requests.some(
            (request) =>
              request.authorization === `Bearer ${generateLocalJwt(RESET_JWT, "service_role")}`,
          ),
        ).toBe(true);
      });
    });

    it.effect("fails a default local reset when the stack database is not running", () => {
      const { layer, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackDatabaseReady: false,
      });
      return Effect.gen(function* () {
        const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
        expect(error).toMatchObject({
          _tag: "ResetLocalDbNotRunningError",
          message: "The local stack is not running.",
          suggestion: `Run \`supabase start\` in ${tmp.current}.`,
        });
        expect(stackApi.resetCalls).toBe(0);
      });
    });

    it.effect("reports a stack whose owner is absent as not running", () => {
      const { layer, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackStatusFailure: new StackError({
          operation: "status",
          message: "Stack owner is not running",
          reason: "owner-unavailable",
        }),
      });
      return Effect.gen(function* () {
        const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
        expect(error).toMatchObject({
          _tag: "ResetLocalDbNotRunningError",
          message: "The local stack is not running.",
          suggestion: `Run \`supabase start\` in ${tmp.current}.`,
        });
        expect(stackApi.resetCalls).toBe(0);
      });
    });

    it.effect("surfaces a release mismatch instead of reporting the stack as not running", () => {
      const message =
        "Stack test is served by release 1.0.0+old, but this client is release 1.0.0+new; stop or destroy the stack (both work across releases) and retry";
      const { layer, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackStatusFailure: new StackError({
          operation: "status",
          message,
          reason: "release-mismatch",
        }),
      });
      return Effect.gen(function* () {
        const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
        expect(error).toMatchObject({ _tag: "StackError", message });
        expect(stackApi.resetCalls).toBe(0);
      });
    });

    it.effect("reports a database that becomes unavailable after the reset as not running", () => {
      const { layer, stackApi } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        stackBackend: true,
        stackUnavailableAfterReset: true,
      });
      return Effect.gen(function* () {
        const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
        expect(error).toMatchObject({
          _tag: "ResetLocalDbNotRunningError",
          message: "owner unavailable",
        });
        expect(stackApi.resetCalls).toBe(1);
      });
    });

    it.effect(
      "keeps the selected stack in the start advice when its database becomes unavailable after the reset",
      () => {
        const { layer, stackApi } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset", "--stack", "feature"],
          isLocal: true,
          stackBackend: true,
          stack: "feature",
          stackUnavailableAfterReset: true,
        });
        return Effect.gen(function* () {
          const error = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
          expect(error).toMatchObject({
            _tag: "ResetLocalDbNotRunningError",
            message: "owner unavailable",
            suggestion: `Run \`supabase start --stack feature\` in ${tmp.current}.`,
          });
          expect(stackApi.resetCalls).toBe(1);
        });
      },
    );

    const BUCKET_TOML = ['project_id = "test"', "[storage.buckets.dogfood]", "public = true"].join(
      "\n",
    );

    it.effect("seeds stack buckets through the gateway when storage is dormant", () => {
      const client = recordingStackStorageHttpClient();
      const { layer } = setup(tmp.current, {
        toml: BUCKET_TOML,
        args: ["db", "reset"],
        isLocal: true,
        yes: true,
        stackBackend: true,
        stackStorageState: "dormant",
        stackApiEndpoint: { url: "http://127.0.0.1:55422", port: 55422 },
        httpClient: client.layer,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(client.requests.some((r) => r.url.includes("127.0.0.1:55422/storage/v1"))).toBe(
          true,
        );
        expect(
          client.requests.some(
            (r) => r.authorization === `Bearer ${generateLocalJwt(RESET_JWT, "service_role")}`,
          ),
        ).toBe(true);
      });
    });

    it.effect("keeps the selected stack in the advice when storage is disabled", () => {
      const { layer, out } = setup(tmp.current, {
        toml: BUCKET_TOML,
        args: ["db", "reset", "--stack", "feature"],
        isLocal: true,
        stackBackend: true,
        stack: "feature",
        stackStorageState: "disabled",
        stackApiEndpoint: { url: "http://127.0.0.1:55424", port: 55424 },
        httpClient: recordingStackStorageHttpClient().layer,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain(
          "run supabase stack stop --stack feature followed by supabase stack start --stack feature " +
            "without -x storage, then supabase seed buckets --stack feature.",
        );
      });
    });

    it.effect("keeps the selected stack in the vector prune hint", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n[storage.vector]\nenabled = true\n[storage.vector.buckets.embeddings]\n',
        args: ["db", "reset", "--stack", "feature"],
        isLocal: true,
        stackBackend: true,
        stack: "feature",
        stackStorageState: "dormant",
        stackApiEndpoint: { url: "http://127.0.0.1:55425", port: 55425 },
        storageRoutes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: "/storage/v1/vector/ListVectorBuckets",
            body: {
              vectorBuckets: [
                { vectorBucketName: "embeddings" },
                { vectorBucketName: "stale-vec" },
              ],
            },
          },
        ],
      });
      return withEmptyConfigEnv(
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("Run supabase seed buckets --stack feature to prune.");
        }),
      );
    });

    it.effect(
      "skips seeding storage buckets and issues no requests when storage is disabled",
      () => {
        const client = recordingStackStorageHttpClient();
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "disabled",
          stackApiEndpoint: { url: "http://127.0.0.1:55423", port: 55423 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain(
            "WARNING: skipped seeding storage buckets: Storage is disabled for this stack.",
          );
          expect(out.stderrText).toContain(
            `Set [storage] enabled = true in ${join(tmp.current, "supabase", "config.toml")}, run supabase stack stop ` +
              "followed by supabase stack start without -x storage, then supabase seed buckets.",
          );
          expect(out.stderrText).not.toContain(
            "Run supabase seed buckets once Storage is available.",
          );
          expect(client.requests).toHaveLength(0);
        });
      },
    );

    it.effect(
      "skips seeding storage buckets silently when storage is disabled and no buckets are configured",
      () => {
        const client = recordingStackStorageHttpClient();
        const { layer, out } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "disabled",
          stackApiEndpoint: { url: "http://127.0.0.1:55429", port: 55429 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).not.toContain("skipped seeding storage buckets");
          expect(client.requests).toHaveLength(0);
        });
      },
    );

    it.effect(
      "skips seeding storage buckets and issues no requests when storage is stopped",
      () => {
        const client = recordingStackStorageHttpClient();
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "stopped",
          stackApiEndpoint: { url: "http://127.0.0.1:55424", port: 55424 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain(
            "WARNING: skipped seeding storage buckets: Storage is stopped for this stack.",
          );
          expect(out.stderrText).toContain("Run supabase seed buckets once Storage is available.");
          expect(client.requests).toHaveLength(0);
        });
      },
    );

    it.effect(
      "seeds immediately when storage is starting, without waiting for it to become ready",
      () => {
        const client = recordingStackStorageHttpClient();
        const { layer } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          yes: true,
          stackBackend: true,
          stackStorageState: "starting",
          stackApiEndpoint: { url: "http://127.0.0.1:55425", port: 55425 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(client.requests.some((r) => r.url.includes("127.0.0.1:55425/storage/v1"))).toBe(
            true,
          );
          expect(
            client.requests.some(
              (r) => r.authorization === `Bearer ${generateLocalJwt(RESET_JWT, "service_role")}`,
            ),
          ).toBe(true);
        });
      },
    );

    it.effect("seeds immediately when storage is stopping, letting the gateway wake it", () => {
      const client = recordingStackStorageHttpClient();
      const { layer, out } = setup(tmp.current, {
        toml: BUCKET_TOML,
        args: ["db", "reset"],
        isLocal: true,
        yes: true,
        stackBackend: true,
        stackStorageState: "stopping",
        stackApiEndpoint: { url: "http://127.0.0.1:55430", port: 55430 },
        httpClient: client.layer,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(client.requests.some((r) => r.url.includes("127.0.0.1:55430/storage/v1"))).toBe(
          true,
        );
        expect(
          client.requests.some(
            (r) => r.authorization === `Bearer ${generateLocalJwt(RESET_JWT, "service_role")}`,
          ),
        ).toBe(true);
        expect(out.stderrText).not.toContain("skipped seeding storage buckets");
      });
    });

    it.effect(
      "warns and completes the reset when the bucket-create gateway request fails (500)",
      () => {
        const client = recordingStackStorageHttpClientBucketCreateFails(500);
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          yes: true,
          stackBackend: true,
          stackStorageState: "dormant",
          stackApiEndpoint: { url: "http://127.0.0.1:55426", port: 55426 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stderrText).toContain("WARNING: skipped seeding storage buckets:");
          expect(out.stderrText).toContain("Run supabase seed buckets once Storage is available.");
          expect(out.stderrText).toContain("Finished ");
        });
      },
    );

    it.effect(
      "warns and completes the reset when the bucket-list gateway request fails at the transport level",
      () => {
        const client = recordingStackStorageHttpClientBucketListTransportFails();
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          yes: true,
          stackBackend: true,
          stackStorageState: "dormant",
          stackApiEndpoint: { url: "http://127.0.0.1:55427", port: 55427 },
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stderrText).toContain("WARNING: skipped seeding storage buckets:");
          expect(out.stderrText).toContain("Run supabase seed buckets once Storage is available.");
          expect(out.stderrText).toContain("Finished ");
        });
      },
    );

    it.effect(
      "reports the specific failed-storage reason (with underlying error) in the pre-check warning",
      () => {
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "failed",
          stackStorageError: "boom",
          stackApiEndpoint: { url: "http://127.0.0.1:55428", port: 55428 },
        });
        return Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain(
            "WARNING: skipped seeding storage buckets: Storage failed to start for this stack: boom. Run supabase seed buckets once Storage is available.",
          );
          expect(out.stderrText).not.toContain("Storage is failed");
        });
      },
    );

    it.effect(
      "warns and completes the reset when storage is seedable but the stack has no API gateway endpoint",
      () => {
        const { layer, out } = setup(tmp.current, {
          toml: BUCKET_TOML,
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "dormant",
          // `stackApiEndpoint` intentionally omitted so `status.endpoints.api` is undefined.
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stderrText).toContain(
            "WARNING: skipped seeding storage buckets: The stack exposes no Storage endpoint.",
          );
          expect(out.stderrText).toContain("Run supabase seed buckets once Storage is available.");
        });
      },
    );

    it.effect(
      "skips seeding silently when no buckets are configured even without an API gateway endpoint",
      () => {
        const client = recordingStackStorageHttpClient();
        const { layer, out } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset"],
          isLocal: true,
          stackBackend: true,
          stackStorageState: "dormant",
          // `stackApiEndpoint` intentionally omitted so `status.endpoints.api` is undefined.
          httpClient: client.layer,
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stderrText).not.toContain("skipped seeding storage buckets");
          expect(client.requests).toHaveLength(0);
        });
      },
    );

    it.effect(
      "fails a local reset before the destructive recreate on a malformed config.toml",
      () => {
        const { layer, child } = setup(tmp.current, {
          toml: 'project_id = "unterminated\n',
          args: ["db", "reset"],
          isLocal: true,
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              _tag: "DbConfigLoadError",
              message: expect.stringContaining("failed to load config"),
            });
          }
          expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "rm")).toBe(
            false,
          );
        });
      },
    );

    it.effect("seeds buckets after a local reset when storage is ready", () => {
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        // No buckets configured, so the seed-buckets core short-circuits, but storage is still
        // inspected first.
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(
          child.spawned.some(
            (s) => s.args[0] === "container" && s.args[1] === "inspect" && s.args[2] === STORAGE_ID,
          ),
        ).toBe(true);
      });
    });

    it.effect("skips bucket seeding when storage is absent (any inspect error)", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        routeOpts: { storageMissing: true },
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Finished ");
      });
    });

    it.effect(
      "confirms overwriting an existing bucket non-interactively and applies the yes default",
      () => {
        const { layer, out, requests } = setup(tmp.current, {
          toml: 'project_id = "test"\n[storage.buckets.images]\n',
          args: ["db", "reset"],
          isLocal: true,
          /* A keystroke waiting on the TTY must not answer the non-interactive prompt. */
          pipedStdin: "n\n",
          storageRoutes: [
            {
              method: "GET",
              match: "/storage/v1/bucket",
              body: [{ name: "images", id: "images" }],
            },
            { method: "PUT", match: "/storage/v1/bucket/images", body: {} },
          ],
        });
        // Ambient `SUPABASE_YES` would take the auto-confirm branch and echo a trailing `y`.
        return withEmptyConfigEnv(
          Effect.gen(function* () {
            yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
            expect(out.stderrText).toContain(
              "already exists. Do you want to overwrite its properties? [Y/n]",
            );
            expect(out.stderrText).not.toContain("overwrite its properties? [Y/n] y");
            expect(out.stderrText).toContain("[Y/n] (using default: yes)");
            expect(out.stderrText).toContain("Updating Storage bucket: images");
            expect(
              requests.some((r) => r.method === "PUT" && r.url.includes("/bucket/images")),
            ).toBe(true);
            expect(out.stderrText).toContain("Finished ");
          }),
        );
      },
    );

    it.effect("warns and completes a local reset when objects_metadata_path is invalid", () => {
      const { layer, out, requests } = setup(tmp.current, {
        toml: 'project_id = "test"\n[storage.buckets.images]\nobjects_path = "./assets"\nobjects_metadata_path = "./assets.json"\n',
        files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": "{" },
        args: ["db", "reset"],
        isLocal: true,
        storageRoutes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain(
          "WARNING: skipped seeding storage buckets: Invalid objects_metadata_path for bucket images: ",
        );
        expect(out.stderrText).toContain("assets.json is not valid JSON.");
        expect(out.stderrText).toContain("Finished ");
        expect(requests).toEqual([]);
      });
    });

    it.effect(
      "keeps a vector bucket that is missing from config.toml (prune declines by default)",
      () => {
        const { layer, out, requests } = setup(tmp.current, {
          toml: 'project_id = "test"\n[storage.vector]\nenabled = true\n[storage.vector.buckets.embeddings]\n',
          args: ["db", "reset"],
          isLocal: true,
          /* A `y` waiting on the TTY must not consent to the prune. */
          pipedStdin: "y\n",
          storageRoutes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            {
              method: "POST",
              match: "/storage/v1/vector/ListVectorBuckets",
              body: {
                vectorBuckets: [
                  { vectorBucketName: "embeddings" },
                  { vectorBucketName: "stale-vec" },
                ],
              },
            },
          ],
        });
        return withEmptyConfigEnv(
          Effect.gen(function* () {
            yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
            expect(out.stderrText).toContain("Do you want to prune it? [y/N] (using default: no)");
            expect(out.stderrText).toContain("Keeping vector bucket");
            expect(out.stderrText).not.toContain("Pruning vector bucket");
            expect(requests.some((r) => r.url.includes("DeleteVectorBucket"))).toBe(false);
            expect(out.stderrText).toContain("Finished ");
          }),
        );
      },
    );

    it.effect("prunes a stale vector bucket when SUPABASE_YES is set in the project dotenv", () => {
      const { layer, out, requests } = setup(tmp.current, {
        toml: 'project_id = "test"\n[storage.vector]\nenabled = true\n[storage.vector.buckets.embeddings]\n',
        files: { "supabase/.env": "SUPABASE_YES=true\n" },
        args: ["db", "reset"],
        isLocal: true,
        storageRoutes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: "/storage/v1/vector/ListVectorBuckets",
            body: {
              vectorBuckets: [
                { vectorBucketName: "embeddings" },
                { vectorBucketName: "stale-vec" },
              ],
            },
          },
          { method: "POST", match: "/storage/v1/vector/DeleteVectorBucket", body: {} },
        ],
      });
      // Shell `SUPABASE_YES` (any value) would shadow the project dotenv under test.
      return withEmptyConfigEnv(
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("Do you want to prune it? [y/N] y");
          expect(out.stderrText).toContain("Pruning vector bucket: stale-vec");
          const deleteBodies = yield* Effect.forEach(
            requests.filter((r) => r.url.includes("DeleteVectorBucket")),
            (r) => Schema.encodeEffect(JsonFromString)(r.body ?? ""),
          );
          expect(deleteBodies.some((body) => body.includes("stale-vec"))).toBe(true);
        }),
      );
    });

    it.effect("prunes a stale vector bucket when a piped y answers the confirmation", () => {
      const { layer, out, requests } = setup(tmp.current, {
        toml: 'project_id = "test"\n[storage.vector]\nenabled = true\n[storage.vector.buckets.embeddings]\n',
        args: ["db", "reset"],
        isLocal: true,
        pipedStdin: "y\n",
        stdinIsTty: false,
        storageRoutes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: "/storage/v1/vector/ListVectorBuckets",
            body: {
              vectorBuckets: [
                { vectorBucketName: "embeddings" },
                { vectorBucketName: "stale-vec" },
              ],
            },
          },
          { method: "POST", match: "/storage/v1/vector/DeleteVectorBucket", body: {} },
        ],
      });
      return withEmptyConfigEnv(
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("Do you want to prune it? [y/N] y");
          expect(out.stderrText).toContain("Pruning vector bucket: stale-vec");
          expect(requests.some((r) => r.url.includes("DeleteVectorBucket"))).toBe(true);
        }),
      );
    });

    it.effect("uses the detected git branch in the Finished line", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
      });
      return withConfigEnv(
        { GITHUB_HEAD_REF: "feature-x" },
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("on branch ");
          expect(out.stderrText).toContain("feature-x");
        }),
      );
    });

    it.effect("emits a json result for a local reset", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        format: "json",
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        const success = out.messages.find((m) => m.type === "success");
        expect(success?.data).toEqual({ version: "" });
      });
    });

    it.effect("still flushes telemetry when the recreate itself fails", () => {
      const { layer, telemetry } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        route: (args) => {
          if (args[0] === "container" && args[1] === "rm") {
            return { exitCode: 1, stderr: ["Error: permission denied"] };
          }
          return defaultLocalResetRoute()(args);
        },
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to remove container");
        }
        expect(telemetry.flushed).toBe(true);
      });
    });

    it.effect("stops the satellites before removing the database container", () => {
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset", "--local"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        const dbRemoval = child.spawned.findIndex(
          (s) => s.args[0] === "container" && s.args[1] === "rm",
        );
        expect(dbRemoval).toBeGreaterThan(-1);
        const stoppedBeforeRemoval = child.spawned
          .slice(0, dbRemoval)
          .filter((s) => s.args[0] === "stop")
          .map((s) => s.args[1]);
        expect(stoppedBeforeRemoval).toHaveLength(4);
        const lastSetupJob = child.spawned.findLastIndex((s) => s.args[0] === "run");
        expect(lastSetupJob).toBeGreaterThan(dbRemoval);
        expect(child.spawned.findIndex((s) => s.args[0] === "restart")).toBeGreaterThan(
          lastSetupJob,
        );
        expect(stoppedBeforeRemoval).toEqual(
          expect.arrayContaining([
            "supabase_storage_test",
            "supabase_auth_test",
            "supabase_realtime_test",
            "supabase_pooler_test",
          ]),
        );
      });
    });

    it.effect("restarts the stopped satellites when the reset fails after stopping them", () => {
      const { layer, out, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset", "--local"],
        isLocal: true,
        route: (args) => (args[0] === "run" ? { exitCode: 1 } : defaultLocalResetRoute()(args)),
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("error running container: exit 1");
        }
        expect(out.stderrText).not.toContain("Restarting containers...");
        expect(child.spawned.filter((s) => s.args[0] === "stop")).toHaveLength(4);
        expect(restartedContainers(child.spawned)).toHaveLength(4);
        expect(restartedContainers(child.spawned)).toEqual(
          expect.arrayContaining([
            "supabase_storage_test",
            "supabase_auth_test",
            "supabase_realtime_test",
            "supabase_pooler_test",
          ]),
        );
      });
    });

    it.effect("restores the satellites without touching the database when a stop fails", () => {
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset", "--local"],
        isLocal: true,
        route: (args) =>
          args[0] === "stop" && args[1] === "supabase_auth_test"
            ? { exitCode: 1, stderr: ["Error: cannot stop"] }
            : defaultLocalResetRoute()(args),
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to stop supabase_auth_test");
        }
        expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "rm")).toBe(
          false,
        );
        expect(restartedContainers(child.spawned)).toHaveLength(4);
      });
    });

    it.effect("warns and keeps the original failure when restoring the satellites fails", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset", "--local"],
        isLocal: true,
        route: (args) =>
          args[0] === "run"
            ? { exitCode: 1 }
            : defaultLocalResetRoute({ restartFails: ["supabase_storage_test"] })(args),
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("error running container: exit 1");
        }
        expect(out.messages).toContainEqual(
          expect.objectContaining({
            type: "warn",
            message: expect.stringContaining("failed to restart supabase_storage_test"),
          }),
        );
      });
    });

    it.effect(
      "leaves the satellites stopped when the reset is interrupted right after removing the database",
      () =>
        Effect.gen(function* () {
          const removingVolume = yield* Deferred.make<void>();
          const base = defaultLocalResetRoute();
          let dbRemoved = false;
          const { layer, out, child } = setup(tmp.current, {
            toml: 'project_id = "test"\n',
            args: ["db", "reset", "--local"],
            isLocal: true,
            route: (args) => {
              if (args[0] === "container" && args[1] === "rm") dbRemoved = true;
              if (args[0] === "volume" && args[1] === "rm") {
                return {
                  exitAfter: Deferred.succeed(removingVolume, undefined).pipe(
                    Effect.andThen(Effect.never),
                  ),
                };
              }
              if (
                dbRemoved &&
                args[0] === "container" &&
                args[1] === "inspect" &&
                args[2] === DB_ID
              ) {
                return { exitCode: 1, stderr: [`Error: No such container: ${DB_ID}`] };
              }
              return base(args);
            },
          });
          const fiber = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.forkChild);
          yield* Deferred.await(removingVolume);
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);

          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(restartedContainers(child.spawned)).toHaveLength(0);
          expect(kongReloadCalls(child.spawned)).toHaveLength(0);
          expect(out.messages).toContainEqual(
            expect.objectContaining({
              type: "warn",
              message:
                "The local database is not running, so storage, auth, realtime and the pooler were left stopped.\nRun supabase stop && supabase start to bring the local stack back.",
            }),
          );
        }),
    );

    it.effect(
      "leaves the satellites stopped when the recreated database exits before it is ready",
      () => {
        const base = defaultLocalResetRoute();
        let dbCreated = false;
        const { layer, out, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset", "--local"],
          isLocal: true,
          route: (args) => {
            if (args[0] === "create") dbCreated = true;
            if (
              dbCreated &&
              args[0] === "container" &&
              args[1] === "inspect" &&
              args[2] === DB_ID
            ) {
              return { stdout: [STOPPED_STATE] };
            }
            return base(args);
          },
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("container is not running: exited");
          }
          expect(dbSetupJobCalls(child.spawned)).toHaveLength(0);
          expect(restartedContainers(child.spawned)).toHaveLength(0);
          expect(kongReloadCalls(child.spawned)).toHaveLength(0);
          expect(out.messages).toContainEqual(
            expect.objectContaining({
              type: "warn",
              message: expect.stringContaining("The local database is not running"),
            }),
          );
        });
      },
    );

    it.effect(
      "restores the satellites when the database cannot be inspected after a failure",
      () => {
        const base = defaultLocalResetRoute();
        let setupStarted = false;
        const { layer, out, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset", "--local"],
          isLocal: true,
          route: (args) => {
            if (args[0] === "run") {
              setupStarted = true;
              return { exitCode: 1 };
            }
            if (
              setupStarted &&
              args[0] === "container" &&
              args[1] === "inspect" &&
              args[2] === DB_ID
            ) {
              return { exitCode: 1, stderr: ["Error: permission denied"] };
            }
            return base(args);
          },
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("error running container: exit 1");
          }
          expect(restartedContainers(child.spawned)).toHaveLength(4);
          expect(kongReloadCalls(child.spawned)).toHaveLength(1);
          expect(out.messages).not.toContainEqual(
            expect.objectContaining({
              type: "warn",
              message: expect.stringContaining("not running"),
            }),
          );
        });
      },
    );

    it.effect(
      "keeps the gateway advice when the Kong reload fails while restoring after a failure",
      () => {
        const { layer, out, child } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset", "--local"],
          isLocal: true,
          route: (args) =>
            args[0] === "run"
              ? { exitCode: 1 }
              : defaultLocalResetRoute({ kongReloadFails: true })(args),
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("error running container: exit 1");
          }
          expect(restartedContainers(child.spawned)).toHaveLength(4);
          expect(out.messages).toContainEqual(
            expect.objectContaining({
              type: "warn",
              message: expect.stringContaining(
                "Local services restarted, but API routes may return 502 until the gateway reloads.",
              ),
            }),
          );
        });
      },
    );

    it.effect("resets the database when a satellite is excluded from the stack", () => {
      const realtimeMissing = (args: ReadonlyArray<string>) =>
        (args[0] === "stop" || args[0] === "restart") && args[1] === "supabase_realtime_test";
      const { layer, out, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset", "--local"],
        isLocal: true,
        route: (args) =>
          realtimeMissing(args)
            ? { exitCode: 1, stderr: [`Error: No such container: ${args[1] ?? ""}`] }
            : defaultLocalResetRoute()(args),
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Finished supabase db reset.\n");
        expect(child.spawned.filter((s) => s.args[0] === "stop").map((s) => s.args[1])).toEqual(
          expect.arrayContaining([
            "supabase_storage_test",
            "supabase_auth_test",
            "supabase_pooler_test",
          ]),
        );
        expect(restartedContainers(child.spawned)).toEqual(
          expect.arrayContaining([
            "supabase_storage_test",
            "supabase_auth_test",
            "supabase_pooler_test",
          ]),
        );
        expect(kongReloadCalls(child.spawned)).toHaveLength(2);
      });
    });

    it.effect("restarts PostgREST after the seed and waits for it before finishing", () => {
      const { layer, out, timeline, readyProbes } = postgrestScenario({});
      return withEnvVar(
        "DOCKER_HOST",
        undefined,
        Effect.gen(function* () {
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(timeline).toEqual([
            "reload kong",
            "restart rest after seed",
            "reload kong",
            `HEAD ${POSTGREST_READY_PATH}`,
          ]);
          expect(readyProbes).toEqual([
            { origin: "http://127.0.0.1:54321", apikey: defaultSecretKey },
          ]);
          expect(out.stderrText).toContain("Finished supabase db reset.\n");
        }),
      );
    });

    it.effect("warns but still finishes when PostgREST never becomes ready", () => {
      const { layer, out, timeline } = postgrestScenario({
        readyStatus: 503,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(
          Effect.provide(layer),
          Effect.provideService(HealthCheckTimeoutSeconds, 0),
        );
        expect(timeline).toContain(`HEAD ${POSTGREST_READY_PATH}`);
        expect(out.stderrText).toContain(
          `WARNING: PostgREST may not serve the reset schema yet: ${REST_ID} unexpected status 503`,
        );
        expect(out.stderrText).toContain("Finished supabase db reset.\n");
      });
    });

    it.effect("skips PostgREST when it is excluded from the stack", () => {
      const { layer, out, timeline } = postgrestScenario({
        restInspectError: `Error: No such container: ${REST_ID}`,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(timeline).toEqual(["reload kong"]);
        expect(out.stderrText).not.toContain("PostgREST may not serve");
        expect(out.stderrText).toContain("Finished supabase db reset.\n");
      });
    });

    it.effect("warns and skips PostgREST when inspecting it fails for another reason", () => {
      const { layer, out, timeline } = postgrestScenario({
        restInspectError: "Cannot connect to the Docker daemon",
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(timeline).toEqual(["reload kong"]);
        expect(out.stderrText).toContain(
          "WARNING: PostgREST may not serve the reset schema yet: failed to inspect container health: Cannot connect to the Docker daemon",
        );
        expect(out.stderrText).toContain("Finished supabase db reset.\n");
      });
    });

    it.effect("warns with Kong's recovery steps when the reload after PostgREST fails", () => {
      const { layer, out, timeline } = postgrestScenario({
        kongReloadFailsAfterRest: true,
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(timeline.some((entry) => entry.startsWith(`HEAD ${POSTGREST_READY_PATH}`))).toBe(
          false,
        );
        expect(out.stderrText).toContain(
          "WARNING: PostgREST may not serve the reset schema yet: failed to reload kong",
        );
        expect(out.stderrText).toContain(`docker restart ${KONG_ID}`);
        expect(out.stderrText).toContain("Finished supabase db reset.\n");
      });
    });
  });

  describe("local reset — Kong reload", () => {
    it.effect("fails the whole command with the exact suggestion when Kong reload fails", () => {
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        routeOpts: { kongReloadFails: true },
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          // Message text is an established output contract, not the raw exit code.
          expect(error).toMatchObject({
            message: expect.stringContaining("failed to reload kong: error executing command"),
            suggestion: expect.stringContaining(
              "Local services restarted, but API routes may return 502",
            ),
          });
          expect(error).toMatchObject({
            suggestion: expect.stringContaining(`docker restart ${KONG_ID}`),
          });
        }
        expect(restartedContainers(child.spawned)).toHaveLength(4);
        expect(kongReloadCalls(child.spawned)).toHaveLength(1);
      });
    });

    it.effect("skips the reload without failing when Kong is excluded from the stack", () => {
      const { layer, out, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        routeOpts: { kongMissing: true },
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Finished ");
        expect(kongReloadCalls(child.spawned)).toHaveLength(0);
      });
    });

    it.effect("skips the reload without failing when Kong is present but stopped", () => {
      const { layer, out, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        routeOpts: { kongNotRunning: true },
      });
      return Effect.gen(function* () {
        yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Finished ");
        expect(kongReloadCalls(child.spawned)).toHaveLength(0);
      });
    });

    it.effect("fails the command when a satellite restart fails", () => {
      const { layer, child } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        isLocal: true,
        routeOpts: { restartFails: ["supabase_storage_test"] },
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to restart supabase_storage_test");
        }
        expect(restartedContainers(child.spawned)).toHaveLength(4);
      });
    });
  });

  describe("local reset — health timeouts", () => {
    it.live("a database that never accepts connections fails the whole recreate", () => {
      const { layer } = setup(tmp.current, {
        toml: `project_id = "test"\n${FAST_HEALTH_TOML}`,
        args: ["db", "reset"],
        isLocal: true,
        neverConnectable: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
      });
    });
  });

  describe("remote reset", () => {
    it.effect("fails a remote reset on a malformed config.toml", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "unterminated\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to load config");
        }
      });
    });

    it.effect("loads an env() boolean in config for a remote reset", () => {
      // Regression: `enabled = "env(VAR)"` must load via env-expansion + boolean
      // parsing (`checkDbConfig`) instead of the strict @supabase/config
      // loader rejecting it.
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n\n[db.migrations]\nenabled = "env(MIGRATIONS_ENABLED)"\n',
        files: migrationFile("20240101000000"),
        confirm: [true],
        env: { MIGRATIONS_ENABLED: "true" },
      });
      return withEnvVar(
        "MIGRATIONS_ENABLED",
        "true",
        Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        }),
      ).pipe((body) => withConfigEnv({ MIGRATIONS_ENABLED: "true" }, body));
    });

    it.effect("rejects --version together with --last", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some("20240101000000"),
          last: Option.some(1),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("[last version]");
      });
    });

    it.effect("rejects a non-integer --version", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some("not-a-number"),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
            _tag: "DbResetInvalidVersionError",
            message: "invalid version number",
          });
        }
      });
    });

    it.effect("fails when --version has no matching migration file", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some("20240101000000"),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "glob supabase/migrations/20240101000000_*.sql: file does not exist",
          );
        }
      });
    });

    it.effect("rejects an out-of-int64-range --version", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some("99999999999999999999"),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
            _tag: "DbResetInvalidVersionError",
            message: "invalid version number",
          });
        }
      });
    });

    it.effect("treats an empty --version like no version at all", () => {
      const { layer, out, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some(""),
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Resetting remote database...");
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
      });
    });

    it.effect("drops schemas and applies migrations + seed on a confirmed remote reset", () => {
      const { layer, out, conn, linkedCache } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: {
          ...migrationFile("20240101000000"),
          "supabase/seed.sql": "insert into t values (1);",
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Resetting remote database...");
        expect(out.stderrText).not.toContain("Connecting to");
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
        expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        expect(out.stderrText).toContain("Seeding data from supabase/seed.sql...");
        expect(linkedCache.cached).toBe(true);
      });
    });

    it.effect("drops every object in one transaction on a remote reset", () => {
      const { layer, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
        const start = conn.execs.indexOf("BEGIN");
        expect(conn.execs.slice(start, start + 3)).toEqual(["BEGIN", dropObjectsSql, "COMMIT"]);
        expect(conn.execs).not.toContain(dropObjectsEachSql);
      });
    });

    it.effect(
      "drops object by object and finishes the reset when the transaction runs out of locks",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          files: migrationFile("20240101000000"),
          confirm: [true],
          failStatement: {
            sql: dropObjectsSql,
            code: "53200",
            message: "out of shared memory",
            hint: "You might need to increase max_locks_per_transaction.",
          },
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(conn.execs).toContain("ROLLBACK");
          expect(conn.execs).toContain(dropObjectsEachSql);
          expect(out.stderrText).toContain("dropping them in separate transactions");
          expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        });
      },
    );

    it.effect(
      "names the ref from a pooler --remote=<db-url> when one object still exhausts the lock table",
      () => {
        const url = `postgresql://postgres.${VALID_REF}:secret@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
        const { layer, out } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          files: migrationFile("20240101000000"),
          args: ["db", "reset", `--remote=${url}`],
          confirm: [true],
          failStatements: [
            {
              sql: dropObjectsSql,
              code: "53200",
              message: "out of shared memory",
              hint: "You might need to increase max_locks_per_transaction.",
            },
            {
              sql: dropObjectsEachSql,
              code: "53200",
              message: "out of shared memory",
              hint: "You might need to increase max_locks_per_transaction.",
            },
          ],
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset({
            ...DEFAULT_FLAGS,
            remote: Option.some({ _tag: "DbUrl", url } as const),
          }).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              _tag: "DbResetApplyError",
              message: "out of shared memory",
              suggestion: expect.stringContaining(
                `supabase postgres-config update --experimental --remote=${VALID_REF} --config max_locks_per_transaction=1024`,
              ),
            });
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              suggestion: expect.stringContaining("The database may be partly reset"),
            });
          }
          expect(out.stderrText).not.toContain("Applying migration");
        });
      },
    );

    it.effect("leaves the suggestion unset when the transaction fails for another reason", () => {
      const { layer, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        confirm: [true],
        failStatement: {
          sql: dropObjectsSql,
          code: "42501",
          message: "must be owner of table t",
        },
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          expect(error).toMatchObject({
            _tag: "DbResetApplyError",
            message: "must be owner of table t",
          });
          expect(error).not.toHaveProperty("suggestion");
        }
        expect(conn.execs).not.toContain(dropObjectsEachSql);
      });
    });

    it.effect("mints a login role and fills the cache through the real resolver and cache", () => {
      const { layer, conn, projectHttp } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: migrationFile("20240101000000"),
        args: ["db", "reset", `--remote=${VALID_REF}`],
        confirm: [true],
        realLayers: true,
      });
      const requests: Array<StubbedRequest> = [];
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const),
        }).pipe(Effect.provide(layer));
        expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
          `GET /v1/projects/${VALID_REF}/config/database/pooler`,
          `POST /v1/projects/${VALID_REF}/network-bans/retrieve`,
          `POST /v1/projects/${VALID_REF}/cli/login-role`,
        ]);
        expect(projectHttp.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
          `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
        ]);
        expect(conn.execs.some((sql) => sql.includes("drop schema if exists"))).toBe(true);
        expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(true);
        assertPermissionDrift({
          command: "db reset",
          activeFlags: { remote: VALID_REF },
          requests: [...asRecordedRequests(requests), ...projectHttp.calls],
          exact: true,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide([Platform.layer, Platform.cryptoLayer]),
        provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
      );
    });

    it.effect("defaults to the local target and makes no Management API request", () => {
      const { layer, projectHttp } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        args: ["db", "reset"],
        realLayers: true,
      });
      const requests: Array<StubbedRequest> = [];
      return withEnvVar(
        "GITHUB_HEAD_REF",
        undefined,
        Effect.gen(function* () {
          yield* stubManagementApi(requests, () => undefined);
          yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          expect(requests).toEqual([]);
          expect(projectHttp.calls).toEqual([]);
          assertPermissionDrift({ command: "db reset", requests: [], exact: true });
        }).pipe(
          Effect.scoped,
          Effect.provide([Platform.layer, Platform.cryptoLayer]),
          provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
        ),
      );
    });

    it.effect(
      "makes no Management API request for the default local target through the real resolver and cache",
      () => {
        const { layer, projectHttp } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          args: ["db", "reset"],
          realLayers: true,
        });
        const requests: Array<StubbedRequest> = [];
        return withEnvVar(
          "GITHUB_HEAD_REF",
          undefined,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* stubManagementApi(requests, () => undefined);
            yield* dbReset(DEFAULT_FLAGS).pipe(Effect.provide(layer));
            expect(requests).toEqual([]);
            expect(projectHttp.calls).toEqual([]);
            expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(
              false,
            );
            assertPermissionDrift({
              command: "db reset",
              activeFlags: {},
              requests: [],
              exact: true,
            });
          }).pipe(
            Effect.scoped,
            Effect.provide([Platform.layer, Platform.cryptoLayer]),
            provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
          ),
        );
      },
    );

    it.effect("fails a remote reset before dropping schemas on an undecryptable secret", () => {
      // Every secret is decrypted while loading config, before the reset runs, so an
      // undecryptable secret must abort before any destructive work.
      const { layer, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n\n[db.vault]\nmy_secret = "encrypted:anything"\n',
        confirm: [true],
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to parse config: missing private key");
        }
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(false);
      });
    });

    it.effect("fails a remote reset before dropping schemas on an empty project_id", () => {
      const { layer, conn } = setup(tmp.current, {
        toml: 'project_id = ""\n',
        confirm: [true],
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "Missing required field in config: project_id",
          );
        }
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(false);
      });
    });

    it.effect(
      "asks once before a remote reset when SUPABASE_YES is set only in the project .env",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          files: { "supabase/.env": "SUPABASE_YES=true\n" },
          confirm: [true],
        });
        return withEmptyConfigEnv(
          Effect.gen(function* () {
            yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
            expect(out.promptConfirmCalls).toHaveLength(1);
            expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
          }),
        );
      },
    );

    it.effect("still caches the linked ref when DB-config resolution fails", () => {
      const { layer, linkedCache } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        resolveFails: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(linkedCache.cached).toBe(true);
        expect(linkedCache.cachedRef).toBe(VALID_REF);
      });
    });

    it.effect("resets to a specific version, applying only migrations up to it", () => {
      const { layer, out, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: {
          ...migrationFile("20240101000000"),
          ...migrationFile("20240202000000"),
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          version: Option.some("20240101000000"),
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Resetting remote database to version: 20240101000000");
        expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        expect(out.stderrText).not.toContain("Applying migration 20240202000000_test.sql...");
        expect(conn).toBeDefined();
      });
    });

    it.effect("resolves --last to a version prefix", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: {
          ...migrationFile("20240101000000"),
          ...migrationFile("20240202000000"),
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        // last=1 → revert the most recent → reset to version 20240101000000.
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED, last: Option.some(1) }).pipe(
          Effect.provide(layer),
        );
        expect(out.stderrText).toContain("Resetting remote database to version: 20240101000000");
      });
    });

    it.effect("reverts all migrations when --last covers the full history", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: { ...migrationFile("20240101000000"), ...migrationFile("20240202000000") },
        confirm: [true],
      });
      return Effect.gen(function* () {
        // last=2 with 2 local migrations → revert all → version "-".
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED, last: Option.some(2) }).pipe(
          Effect.provide(layer),
        );
        expect(out.stderrText).toContain("Resetting remote database to version: -");
      });
    });

    it.effect("skips seeding with --no-seed", () => {
      const { layer, out } = setup(tmp.current, {
        noSeed: true,
        toml: 'project_id = "test"\n',
        files: {
          ...migrationFile("20240101000000"),
          "supabase/seed.sql": "insert into t values (1);",
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED, noSeed: Option.some(true) }).pipe(
          Effect.provide(layer),
        );
        expect(out.stderrText).not.toContain("Seeding data from");
      });
    });

    it.effect(
      "applies configured schema files instead of replaying migrations on an experimental remote reset",
      () => {
        const { layer, out, conn, resolver, linkedCache } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            ...migrationFile("20240101000000", "create table migrated_table ();"),
            "supabase/seed.sql": "insert into t values (1);",
          },
          experimental: true,
          args: ["db", "reset", "--remote"],
          confirm: [true],
          ref: VALID_REF,
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: Option.some({ _tag: "Linked" }) }).pipe(
            Effect.provide(layer),
          );
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table migrated_table"))).toBe(false);
          expect(out.stderrText).not.toContain("Applying migration");
          expect(out.stderrText).toContain("Seeding data from supabase/seed.sql...");
          expect(resolver.calls).toBe(1);
          expect(linkedCache.cached).toBe(true);
          expect(linkedCache.cachedRef).toBe(VALID_REF);
        });
      },
    );

    it.effect(
      "applies schema files across multiple schema_paths patterns in declaration order, sorted within each pattern",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["zz/*.sql", "aa/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/zz/b.sql": "create table zz_b ();",
            "supabase/zz/a.sql": "create table zz_a ();",
            "supabase/aa/b.sql": "create table aa_b ();",
            "supabase/aa/a.sql": "create table aa_a ();",
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          const order = conn.execs
            .map((s) => /create table (\w+) \(\)/.exec(s)?.[1])
            .filter((name): name is string => name !== undefined);
          expect(order).toEqual(["zz_a", "zz_b", "aa_a", "aa_b"]);
        });
      },
    );

    it.effect(
      "expands a schema_paths directory entry to its nested .sql files on an experimental remote reset",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["some-dir"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/some-dir/01_top.sql": "create table dir_top ();",
            "supabase/some-dir/nested/02_nested.sql": "create table dir_nested ();",
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table dir_top"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table dir_nested"))).toBe(true);
        });
      },
    );

    it.effect(
      "silently applies nothing when schema_paths is unset on an experimental remote reset",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[experimental.pgdelta]\nenabled = false\n',
          files: migrationFile("20240101000000", "create table migrated_table ();"),
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table migrated_table"))).toBe(false);
          expect(out.stderrText).not.toContain("Applying migration");
        });
      },
    );

    it.effect(
      "replays migrations instead of schema files on an experimental remote reset when no pg-delta config is set (pg-delta is the default)",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            ...migrationFile("20240101000000", "create table migrated_table ();"),
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table migrated_table"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(false);
          expect(out.stderrText).toContain("Applying migration");
          const warning = out.stderrText.indexOf(
            "[db.migrations].schema_paths is not applied while pg-delta is enabled",
          );
          expect(warning).toBeGreaterThanOrEqual(0);
          expect(warning).toBeLessThan(out.stderrText.indexOf("Resetting remote database"));
        });
      },
    );

    it.live(
      "warns before the prompt that schema_paths is ignored on an experimental remote reset with migrations disabled",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nenabled = false\nschema_paths = ["schemas/*.sql"]\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            ...migrationFile("20240101000000", "create table migrated_table ();"),
          },
          experimental: true,
          confirm: [false],
        });
        return Effect.gen(function* () {
          // Declining the prompt proves the warning was printed before it.
          const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
            Effect.provide(layer),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) return;
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
            _tag: "HostedMutationDeclinedError",
          });
          expect(out.stderrText).toContain(
            "[db.migrations].schema_paths is not applied while pg-delta is enabled",
          );
          expect(conn.execs).toEqual([]);
        });
      },
    );

    it.effect(
      "replays migrations instead of schema files on an experimental remote reset with a resolved version",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            ...migrationFile("20240101000000", "create table migrated_table ();"),
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({
            ...DEFAULT_FLAGS,
            remote: REMOTE_LINKED,
            version: Option.some("20240101000000"),
          }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table migrated_table"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(false);
        });
      },
    );

    it.effect(
      "fails an experimental remote reset when no schema_paths pattern matches anything",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["nomatch/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
            Effect.provide(layer),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("no files matched pattern: supabase/nomatch/*.sql");
            expect(causeText).not.toContain("See schema file");
            expect(Cause.findErrorOption(exit.cause)).not.toEqual(
              Option.some(
                expect.objectContaining({ suggestion: expect.stringContaining("See schema file") }),
              ),
            );
          }
          expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
        });
      },
    );

    it.effect(
      "ignores a partial schema_paths glob failure once at least one pattern matches",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql", "typo/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            // Present so the seed glob's own "no files matched" warning doesn't show up here too.
            "supabase/seed.sql": "insert into t values (1);",
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(true);
          expect(out.stderrText).not.toContain("no files matched pattern");
        });
      },
    );

    it.effect(
      "attaches the schema-file suggestion when a schema file fails to apply on an experimental remote reset",
      () => {
        const { layer } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: { "supabase/schemas/01_users.sql": "not valid sql;" },
          experimental: true,
          confirm: [true],
          execFailsOn: "not valid sql",
          execFailsMessage: 'syntax error at or near "not"',
        });
        return Effect.gen(function* () {
          const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
            Effect.provide(layer),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("syntax error at or near");
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              suggestion: expect.stringContaining("See schema file:"),
            });
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              suggestion: expect.stringContaining("supabase/schemas/01_users.sql"),
            });
          }
        });
      },
    );

    // Windows ignores POSIX modes and root bypasses them; both get an injected failure instead.
    const posixModesEnforced = process.platform !== "win32" && process.getuid?.() !== 0;

    /** Denies `method` on `target` for the enclosing scope and returns the FileSystem to run with. */
    const denyAccess = Effect.fnUntraced(function* (
      target: string,
      method: "readFileString" | "readDirectory",
      restoreMode: number,
    ) {
      const fs = yield* FileSystem.FileSystem;
      if (posixModesEnforced) {
        yield* Effect.acquireRelease(fs.chmod(target, 0o000), () =>
          fs.chmod(target, restoreMode).pipe(Effect.orDie),
        );
        return fs;
      }
      const denied = (p: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method,
            pathOrDescriptor: p,
            description: "permission denied",
          }),
        );
      const overridden: FileSystem.FileSystem =
        method === "readFileString"
          ? {
              ...fs,
              readFileString: (p, encoding) =>
                p === target ? denied(p) : fs.readFileString(p, encoding),
            }
          : {
              ...fs,
              readDirectory: (p, options) =>
                p === target ? denied(p) : fs.readDirectory(p, options),
            };
      return overridden;
    });

    it.effect(
      "does not attach the schema-file suggestion when a schema file cannot be READ on an experimental remote reset",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const schemaFile = path.join(tmp.current, "supabase", "schemas", "01_users.sql");
          yield* fs.makeDirectory(path.dirname(schemaFile), { recursive: true });
          yield* fs.writeFileString(schemaFile, "create table schema_users ();");
          const deniedFs = yield* denyAccess(schemaFile, "readFileString", 0o644);
          const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
            Effect.provideService(FileSystem.FileSystem, deniedFs),
            Effect.provide(layer),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("failed to open migration file");
            expect(causeText).not.toContain("See schema file");
            expect(Cause.findErrorOption(exit.cause)).not.toEqual(
              Option.some(
                expect.objectContaining({
                  suggestion: expect.stringContaining("See schema file"),
                }),
              ),
            );
          }
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(false);
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect(
      "fails an experimental remote reset (without silently succeeding) when a matched schema_paths directory cannot be walked",
      () => {
        const { layer, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas"]\n\n[experimental.pgdelta]\nenabled = false\n',
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const schemasDir = path.join(tmp.current, "supabase", "schemas");
          yield* fs.makeDirectory(schemasDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(schemasDir, "01_users.sql"),
            "create table schema_users ();",
          );
          const deniedFs = yield* denyAccess(schemasDir, "readDirectory", 0o755);
          const exit = yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(
            Effect.provideService(FileSystem.FileSystem, deniedFs),
            Effect.provide(layer),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("failed to walk matched directory");
            expect(causeText).not.toContain("See schema file");
            expect(Cause.findErrorOption(exit.cause)).not.toEqual(
              Option.some(
                expect.objectContaining({
                  suggestion: expect.stringContaining("See schema file"),
                }),
              ),
            );
          }
          expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(false);
        }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );

    it.effect(
      "takes the native experimental schema-files path via SUPABASE_EXPERIMENTAL in the project .env",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/.env": "SUPABASE_EXPERIMENTAL=true\n",
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            ...migrationFile("20240101000000", "create table migrated_table ();"),
          },
          confirm: [true],
          // No experimental flag / shell env — only the project .env sets it.
        });
        return withEmptyConfigEnv(
          Effect.gen(function* () {
            yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
            expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(true);
            expect(conn.execs.some((s) => s.includes("create table migrated_table"))).toBe(false);
            expect(out.stderrText).not.toContain("Applying migration");
          }),
        );
      },
    );

    it.effect("attaches the seed-flag conflict suggestion to --no-seed + --sql-paths", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          noSeed: Option.some(true),
          sqlPaths: Option.some(["seed.sql"]),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("--no-seed cannot be used with --sql-paths");
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
            suggestion: expect.stringContaining("Use either"),
          });
        }
      });
    });

    it.effect(
      "applies configured schema files and skips seeding on an experimental --remote=<db-url> reset",
      () => {
        const { layer, conn, resolver } = setup(tmp.current, {
          noSeed: true,
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: { "supabase/schemas/01_users.sql": "create table schema_users ();" },
          experimental: true,
          args: ["db", "reset", "--remote=postgresql://db.example.com:5432/postgres"],
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({
            ...DEFAULT_FLAGS,
            remote: Option.some({
              _tag: "DbUrl",
              url: "postgresql://db.example.com:5432/postgres",
            }),
            noSeed: Option.some(true),
          }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(true);
          expect(conn.execs.some((s) => s.includes("insert into"))).toBe(false);
          expect(resolver.calls).toBe(1);
        });
      },
    );

    it.effect("recreates to a specific --version on a local db-url reset", () => {
      const { layer, out, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: migrationFile("20240101000000"),
        args: ["db", "reset", "--remote=postgresql://localhost:54322/postgres"],
        isLocal: true,
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: Option.some({
            _tag: "DbUrl",
            url: "postgresql://localhost:54322/postgres",
          } as const),
          version: Option.some("20240101000000"),
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Resetting local database to version: 20240101000000");
        expect(conn.execs.some((sql) => sql.includes("insert into"))).toBe(false);
      });
    });

    it.effect("resets a --remote=<db-url> target without loading a remote config override", () => {
      const { layer, out, conn } = setup(tmp.current, {
        // No config file → embedded defaults (migrations + seed enabled).
        files: migrationFile("20240101000000"),
        args: ["db", "reset", "--remote=postgresql://db.example.com:5432/postgres"],
        isLocal: false,
        omitRef: true,
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: Option.some({
            _tag: "DbUrl",
            url: "postgresql://db.example.com:5432/postgres",
          } as const),
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Resetting remote database...");
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
      });
    });

    it.effect("announces a matching [remotes.*] override", () => {
      const { layer, out } = setup(tmp.current, {
        toml: `project_id = "base"\n\n[remotes.preview]\nproject_id = "${VALID_REF}"\n`,
        confirm: [true],
        ref: VALID_REF,
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Loading config override: [remotes.preview]");
      });
    });

    it.effect("skips migrations and seed when both are disabled in config", () => {
      const { layer, out, conn } = setup(tmp.current, {
        toml: 'project_id = "test"\n\n[db.migrations]\nenabled = false\n\n[db.seed]\nenabled = false\n',
        files: {
          ...migrationFile("20240101000000"),
          "supabase/seed.sql": "insert into t values (1);",
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
        expect(conn.execs.some((s) => s.includes("drop schema if exists"))).toBe(true);
        expect(out.stderrText).not.toContain("Applying migration");
        expect(out.stderrText).not.toContain("Seeding data from");
      });
    });

    it.effect("emits a json result for a confirmed remote reset (--yes)", () => {
      const { layer, out } = setup(tmp.current, {
        toml: 'project_id = "test"\n',
        files: migrationFile("20240101000000"),
        format: "json",
        yes: true,
      });
      return Effect.gen(function* () {
        yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
        const success = out.messages.find((m) => m.type === "success");
        expect(success?.data).toEqual({ version: "" });
      });
    });

    describe("seeding into a target that matched a [remotes.*] block", () => {
      const REMOTE_TOML = `project_id = "base"\n\n[remotes.preview]\nproject_id = "${VALID_REF}"\n`;
      const remoteSeed = (
        opts: {
          yes?: boolean;
          confirm?: ReadonlyArray<boolean>;
          env?: Readonly<Record<string, string>>;
          sqlPaths?: ReadonlyArray<string>;
          remoteBlock?: string;
        } = {},
      ) =>
        setup(tmp.current, {
          toml: `${REMOTE_TOML}${opts.remoteBlock ?? ""}`,
          files: {
            ...migrationFile("20240101000000"),
            "supabase/seed.sql": "insert into t values (1);",
            "supabase/custom-seed.sql": "insert into t values (2);",
          },
          sqlPaths: "sqlPaths" in opts ? opts.sqlPaths : ["custom-seed.sql"],
          yes: opts.yes,
          confirm: opts.confirm,
          env: opts.env,
        });
      const flags = {
        ...DEFAULT_FLAGS,
        remote: REMOTE_LINKED,
        sqlPaths: Option.some(["custom-seed.sql"]),
      };
      const seeded = (out: { readonly stderrText: string }) =>
        out.stderrText.includes("Seeding data from supabase/custom-seed.sql...");
      const SEED_PLAN = "seed 1 file into [remotes.preview] (seeding enabled by --sql-paths)";

      it.effect("names the seed files and the matched remote in the single reset question", () => {
        const { layer, out } = remoteSeed({ confirm: [true] });
        return Effect.gen(function* () {
          yield* dbReset(flags).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.promptConfirmCalls[0]?.opts?.defaultValue).toBe(false);
          expect(out.stderrText).toContain(SEED_PLAN);
          expect(seeded(out)).toBe(true);
        });
      });

      it.effect("proceeds without asking under --yes", () => {
        const { layer, out } = remoteSeed({ yes: true });
        return Effect.gen(function* () {
          yield* dbReset(flags).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(0);
          expect(out.stderrText).toContain("Confirmed by --yes: Reset the remote database");
          expect(seeded(out)).toBe(true);
        });
      });

      it.effect("names the seed in the single question when the matched remote enables it", () => {
        const { layer, out } = remoteSeed({
          confirm: [true],
          remoteBlock: "\n[remotes.preview.db.seed]\nenabled = true\n",
          sqlPaths: undefined,
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.stderrText).toContain("seed 1 file into [remotes.preview]");
          expect(out.stderrText).toContain("Seeding data from supabase/seed.sql...");
        });
      });

      it.effect("leaves seeding out of the question when the matched remote disables it", () => {
        const { layer, out } = setup(tmp.current, {
          toml: REMOTE_TOML,
          files: migrationFile("20240101000000"),
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.stderrText).not.toContain("seed 1 file");
          expect(out.stderrText).not.toContain("Seeding data from");
        });
      });

      it.effect("names the seed without a remote when the target matched no remote block", () => {
        const { layer, out } = setup(tmp.current, {
          toml: 'project_id = "test"\n',
          files: {
            ...migrationFile("20240101000000"),
            "supabase/custom-seed.sql": "insert into t values (2);",
          },
          sqlPaths: ["custom-seed.sql"],
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset(flags).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.stderrText).toContain("seed 1 file\n");
          expect(out.stderrText).not.toContain("[remotes.");
          expect(seeded(out)).toBe(true);
        });
      });

      it.effect("SUPABASE_DB_SEED_ENABLED beats the remote's disabled default", () => {
        const { layer, out } = remoteSeed({
          confirm: [true],
          env: { SUPABASE_DB_SEED_ENABLED: "true" },
          sqlPaths: undefined,
        });
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.stderrText).toContain("seed 1 file into [remotes.preview]");
        });
      });
    });

    describe("the apply step in the single reset question", () => {
      const remoteReset = (toml: string, extra: { experimental?: boolean } = {}) =>
        setup(tmp.current, {
          toml,
          files: {
            ...migrationFile("20240101000000"),
            "supabase/schemas/01_users.sql": "create table schema_users ();",
          },
          confirm: [true],
          ref: VALID_REF,
          ...extra,
        });

      it.effect("names the local migrations when migrations are enabled", () => {
        const { layer, out } = remoteReset('project_id = "test"\n');
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain("drop every user schema\napply local migrations\n");
          expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        });
      });

      it.effect("names no apply step when migrations are disabled", () => {
        const { layer, out } = remoteReset(
          'project_id = "test"\n\n[db.migrations]\nenabled = false\n',
        );
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.promptConfirmCalls).toHaveLength(1);
          expect(out.stderrText).toContain("drop every user schema");
          expect(out.stderrText).not.toContain("apply local migrations");
          expect(out.stderrText).not.toContain("apply the declarative schema files");
          expect(out.stderrText).not.toContain("Applying migration");
        });
      });

      it.effect("names the schema files instead of the migrations when they apply", () => {
        const { layer, out } = remoteReset(
          'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          { experimental: true },
        );
        return Effect.gen(function* () {
          yield* dbReset({ ...DEFAULT_FLAGS, remote: REMOTE_LINKED }).pipe(Effect.provide(layer));
          expect(out.stderrText).toContain(
            "drop every user schema\napply the declarative schema files\n",
          );
          expect(out.stderrText).not.toContain("apply local migrations");
        });
      });
    });

    it.effect("rejects --no-seed together with --sql-paths", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          noSeed: Option.some(true),
          sqlPaths: Option.some(["seed.sql"]),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("--no-seed cannot be used with --sql-paths");
        }
      });
    });

    it.effect("rejects an empty --sql-paths value", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          sqlPaths: Option.some([""]),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "--sql-paths requires a non-empty path or glob pattern",
          );
        }
      });
    });

    it.effect("rejects a negative --last value", () => {
      const { layer } = setup(tmp.current, { toml: 'project_id = "test"\n' });
      return Effect.gen(function* () {
        const exit = yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          last: Option.some(-1),
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("invalid argument");
          expect(causeText).toContain("expected an unsigned integer");
        }
      });
    });

    it.effect("seeds an absolute --sql-paths file on a remote reset", () => {
      const { layer, out } = setup(tmp.current, {
        sqlPaths: [`${tmp.current}/external-seed.sql`],
        toml: 'project_id = "test"\n',
        files: migrationFile("20240101000000"),
        confirm: [true],
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absSeed = path.join(tmp.current, "external-seed.sql");
        yield* fs.writeFileString(absSeed, "insert into t values (3);");
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          sqlPaths: Option.some([absSeed]),
        }).pipe(Effect.provide(layer));
        // Seed paths are reported forward-slashed on every platform, drive letter included.
        expect(out.stderrText).toContain(
          `Seeding data from ${absSeed.replaceAll(path.sep, "/")}...`,
        );
      }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
    });

    it.effect("warns and seeds from --sql-paths overriding config on a remote reset", () => {
      const { layer, out } = setup(tmp.current, {
        sqlPaths: ["custom-seed.sql"],
        // Seed disabled in config — --sql-paths must force-enable it.
        toml: 'project_id = "test"\n\n[db.seed]\nenabled = false\n',
        files: {
          ...migrationFile("20240101000000"),
          "supabase/custom-seed.sql": "insert into t values (2);",
        },
        confirm: [true],
      });
      return Effect.gen(function* () {
        yield* dbReset({
          ...DEFAULT_FLAGS,
          remote: REMOTE_LINKED,
          sqlPaths: Option.some(["custom-seed.sql"]),
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("--sql-paths overrides [db.seed].sql_paths");
        expect(out.stderrText).toContain("Seeding data from supabase/custom-seed.sql...");
      });
    });

    it.effect(
      "seeds from --sql-paths on an experimental remote reset, independently of the schema-files apply",
      () => {
        const { layer, out, conn } = setup(tmp.current, {
          sqlPaths: ["custom-seed.sql"],
          toml: 'project_id = "test"\n\n[db.migrations]\nschema_paths = ["schemas/*.sql"]\n\n[experimental.pgdelta]\nenabled = false\n',
          files: {
            "supabase/schemas/01_users.sql": "create table schema_users ();",
            "supabase/custom-seed.sql": "insert into t values (2);",
          },
          experimental: true,
          confirm: [true],
        });
        return Effect.gen(function* () {
          yield* dbReset({
            ...DEFAULT_FLAGS,
            remote: REMOTE_LINKED,
            sqlPaths: Option.some(["custom-seed.sql"]),
          }).pipe(Effect.provide(layer));
          expect(conn.execs.some((s) => s.includes("create table schema_users"))).toBe(true);
          expect(out.stderrText).toContain("Seeding data from supabase/custom-seed.sql...");
        });
      },
    );
  });

  describeDbTargetSelection("db reset", {
    dbUrl: true,
    workdir: () => tmp.current,
    around: (row) => withEnvVar("GITHUB_HEAD_REF", undefined, row),
    attempt: ({ workdir, args, target }) => {
      const ctx = setup(workdir, {
        toml: 'project_id = "test"\n',
        files: { "supabase/seed.sql": "select 1;\n" },
        args,
        confirm: [true],
        isLocal: Option.isNone(target.remote) && !target.linked,
      });
      const branchApi = branchListApi();
      return {
        layer: Layer.merge(ctx.layer, branchApi.layer),
        out: ctx.out,
        run: dbReset({ ...DEFAULT_FLAGS, ...target }),
        target: () => ctx.resolver.inputs[0]?.target,
        cachedRef: () => ctx.linkedCache.cachedRef,
        branchLookups: () => branchApi.requests,
        apiRequests: () => [...branchApi.requests, ...ctx.platformApi.requests],
      };
    },
  });
});

describeHostedConsent("db reset", {
  setup: (workdir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = `${workdir}/supabase/migrations`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${dir}/20240101000000_test.sql`, "create table t ();");
    }),
  invoke: ({ workdir }) => {
    const conn = mockConnection();
    const child = mockContainerCliSpawner(defaultLocalResetRoute());
    const stackApi = mockResetStackApi({ workdir, ready: true });
    return {
      run: dbReset({
        ...DEFAULT_FLAGS,
        remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const),
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            mockResolver({ isLocal: false, ref: VALID_REF }).layer,
            conn.layer,
            cliConfigValuesTestLayer,
            child.layer,
            mockLocalDockerEngineUnavailableLayer,
            alwaysReadyHttpClientLayer,
            dockerRunLayer.pipe(
              Layer.provide(child.layer),
              Layer.provide(mockProcessControl().layer),
            ),
            Layer.succeed(DnsResolverFlag, "native"),
            Layer.succeed(NetworkIdFlag, Option.none()),
            Layer.succeed(ExperimentalFlag, false),
            Layer.succeed(DebugFlag, false),
            stackBackendLayer("legacy"),
            stackApi.layer,
            Layer.succeed(StackCatalogSetup, { apply: () => Effect.void }),
          ),
        ),
      ),
      mutations: () => conn.execs.length,
    };
  },
});
