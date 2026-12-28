import * as Platform from "../../../shared/runtime/platform.ts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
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
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

import {
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
} from "../../../../tests/helpers/mocks.ts";
import { EXEC_FAILED_STATE } from "../../../../tests/helpers/docker-health.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { configValuesLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { unusedGateway } from "../../../../tests/helpers/unused-stack.ts";
import {
  mockCommandSettings,
  mockLocalDockerEngineUnavailableLayer,
  mockTelemetryStateTracked,
  useTempWorkdir,
  sequentialExecBatch,
  withConfigEnv,
  withEmptyConfigEnv,
} from "../../../../tests/helpers/command-mocks.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import {
  DebugFlag,
  ExperimentalFlag,
  NetworkIdFlag,
} from "../../../command-internal/global-flags.ts";
import type { OutputFormat } from "../../../shared/output/types.ts";
import { LocalDockerEngine } from "../../../command-internal/db-bootstrap/local-db-running.ts";
import { ContainerStartError } from "../../../command-internal/db-bootstrap/container-lifecycle.ts";
import { HealthCheckTimeoutError } from "../../../command-internal/db-bootstrap/health-check.ts";
import { DbConnectError } from "../../../command-internal/db-connection.errors.ts";
import { DbConnection, type DbSession } from "../../../command-internal/db-connection.service.ts";
import { dockerRunLayer } from "../../../command-internal/docker-run.layer.ts";
import { dbStart } from "./start.handler.ts";
import type { DbStartFlags } from "./start.command.ts";
import { stackLocalDatabaseConn } from "../../../command-internal/stack-local-database.ts";
import { MigrationChecksBlockedError } from "../../../command-internal/migration-checks.ts";
import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import type { ArtifactPin } from "@supabase/stack/internal/artifacts";
import {
  StackCatalogSetup,
  StackCatalogSetupError,
} from "../../../command-internal/stack-catalog-setup.ts";
import {
  StackError,
  holdExclusiveLock,
  isLockBusy,
  type DatabaseInstance,
  type ListenAddress,
  type ServiceCreation,
  type ServiceCreationInput,
  type Stack,
} from "@supabase/stack/effect";
import { database15, selection } from "../../../../tests/helpers/pins.ts";
import { WIDE_LISTEN_ADDRESS_WARNING } from "../../../command-internal/stack-listen-address.ts";

const DEFAULT_FLAGS: DbStartFlags = { fromBackup: Option.none(), skipChecks: false };
const PG_NET_CREATE_FINGERPRINT = "create extension if not exists pg_net schema extensions";
const PG_NET_DROP_FINGERPRINT = "drop extension if exists pg_net";

function flags(fromBackup?: string): DbStartFlags {
  return {
    fromBackup: fromBackup === undefined ? Option.none() : Option.some(fromBackup),
    skipChecks: false,
  };
}

interface SpawnRecord {
  readonly args: ReadonlyArray<string>;
}

type RouteResult = {
  readonly exitCode?: number;
  readonly stdout?: ReadonlyArray<string>;
  /** Raw stdout bytes, for binary payloads such as the tar `docker cp -` streams. */
  readonly stdoutBytes?: Uint8Array;
  readonly stderr?: ReadonlyArray<string>;
};

/** A single-container version of `start.integration.test.ts`'s `mockStartContainerCliSpawner`. */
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
        const stdoutBytes =
          result.stdoutBytes !== undefined
            ? [result.stdoutBytes]
            : (result.stdout ?? []).map((line) => encoder.encode(`${line}\n`));
        const stderrBytes = (result.stderr ?? []).map((line) => encoder.encode(`${line}\n`));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(6000 + spawned.length),
          stdout: Stream.fromIterable(stdoutBytes),
          stderr: Stream.fromIterable(stderrBytes),
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode ?? 0)),
          exitStatus: Effect.succeed({
            _tag: "Exited" as const,
            code: ChildProcessSpawner.ExitCode(result.exitCode ?? 0),
          }),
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

const HEALTHY_STATE = '{"Running":true,"Status":"running","Health":{"Status":"healthy"}}';
const STARTING_STATE = '{"Running":true,"Status":"running","Health":{"Status":"starting"}}';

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

/** The single `docker create` call for the `db` container, if one happened. */
function createArgs(spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> | undefined {
  return spawned.find((s) => s.args[0] === "create")?.args;
}

/** Every `-v <bind>` value passed to `docker create`. */
function bindsFromCreateArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const binds: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-v") binds.push(args[i + 1] ?? "");
  }
  return binds;
}

/** The three one-shot migrate jobs (`startSetupLocalDatabase`'s `DockerRun` calls). */
function dbSetupJobCalls(spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<SpawnRecord> {
  return spawned.filter((s) => s.args[0] === "run" && s.args[1] === "--rm");
}

/** The rollback's closing step; nothing else in `db start` prunes networks. */
function rollbackWasAttempted(spawned: ReadonlyArray<SpawnRecord>): boolean {
  return spawned.some((s) => s.args[0] === "network" && s.args[1] === "prune");
}

const TEARDOWN_VERBS: ReadonlySet<string | undefined> = new Set(["rm", "stop", "kill", "prune"]);

/** Every command that stops, removes, or prunes something, in spawn order. */
function teardownCommands(spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<string> {
  return spawned
    .filter((s) => TEARDOWN_VERBS.has(s.args[0]) || TEARDOWN_VERBS.has(s.args[1]))
    .map((s) => s.args.join(" "));
}

function volumeRemovals(spawned: ReadonlyArray<SpawnRecord>): ReadonlyArray<ReadonlyArray<string>> {
  return spawned
    .filter((s) => s.args[0] === "volume" && (s.args[1] === "rm" || s.args[1] === "prune"))
    .map((s) => s.args);
}

/** Stateful default route: only created containers inspect successfully, matching Docker across initial state detection and post-create health waits. Existing volume by default (a restart). */
function defaultRoute() {
  const created = new Set<string>();
  return (args: ReadonlyArray<string>): RouteResult => {
    if (args[0] === "image" && args[1] === "inspect") return { exitCode: 0 };
    if (args[0] === "network" && args[1] === "inspect") return { exitCode: 1 };
    if (args[0] === "network" && args[1] === "create") return { exitCode: 0 };
    if (args[0] === "volume" && args[1] === "inspect") return { exitCode: 0 };
    if (args[0] === "volume" && args[1] === "create") return { exitCode: 0 };
    if (args[0] === "context" && args[1] === "inspect") return { exitCode: 1 };
    if (args[0] === "create") {
      const name = containerNameFromCreateArgs(args);
      created.add(name);
      return { stdout: [fakeContainerId(name)] };
    }
    if (args[0] === "start") return { exitCode: 0 };
    if (args[0] === "container" && args[1] === "inspect") {
      const id = args[2] ?? "";
      if (!created.has(id)) {
        return { exitCode: 1, stderr: [`Error: No such container: ${id}`] };
      }
      return { stdout: [HEALTHY_STATE] };
    }
    if (args[0] === "logs") return { exitCode: 0 };
    if (args[0] === "ps") return { stdout: [] };
    return { exitCode: 0 };
  };
}

/** Overrides the default route's "volume already exists" answer to simulate a brand-new Postgres volume. */
function freshVolumeRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) => {
    if (args[0] === "volume" && args[1] === "inspect") {
      return { exitCode: 1, stderr: [`Error: No such volume: ${args[2] ?? ""}`] };
    }
    return base(args);
  };
}

/** Docker's answer when the created Postgres container's data directory holds no `PG_VERSION`, i.e. `initdb` never ran. */
function uninitialisedDataDirRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) => {
    const source = args[1];
    if (
      args[0] === "cp" &&
      source?.endsWith(":/var/lib/postgresql/data/PG_VERSION") === true &&
      args[2] === "-"
    ) {
      return {
        exitCode: 1,
        stderr: [
          `Error response from daemon: Could not find the file /var/lib/postgresql/data/PG_VERSION in container ${source.split(":")[0]}`,
        ],
      };
    }
    return base(args);
  };
}

/** `docker start` of the Postgres container exits non-zero, as when the runtime cannot launch it. */
function dbStartFailsRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) =>
    args[0] === "start" && args[1] === fakeContainerId(DB_CONTAINER)
      ? {
          exitCode: 1,
          stderr: [
            "Error response from daemon: failed to create task for container: OCI runtime create failed",
          ],
        }
      : base(args);
}

/** Docker's HEALTHCHECK can never launch on this host, so every created container reports exec-failed health. */
function execFailedHealthRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) => {
    const result = base(args);
    return args[0] === "container" && args[1] === "inspect" && result.stdout?.[0] === HEALTHY_STATE
      ? { stdout: [EXEC_FAILED_STATE] }
      : result;
  };
}

/**
 * Makes `isLocalDbRunning`'s pre-bring-up `container inspect` succeed unconditionally,
 * simulating an already-up local db — the already-running short-circuit returns before any
 * other `container inspect` call happens.
 */
function alreadyRunningRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) => {
    if (args[0] === "container" && args[1] === "inspect") return { stdout: [HEALTHY_STATE] };
    return base(args);
  };
}

const DB_PROJECT_ID = Option.some("test");
const DB_CONTAINER = "supabase_db_test";
const BITBUCKET_ENV = "BITBUCKET_CLONE_DIR=/opt/atlassian/pipelines/agent/build\n";

interface DbContainerState {
  readonly Running: boolean;
  readonly Status: string;
}

/**
 * A db container left behind in `state`: `container inspect` reports it as a real `docker
 * container inspect` array payload until `container rm` removes it, and a same-name `create`
 * conflicts until then, as Docker's name uniqueness would.
 */
function leftBehindDbRoute(
  state: DbContainerState,
  base: (args: ReadonlyArray<string>) => RouteResult,
  network?: string,
): (args: ReadonlyArray<string>) => RouteResult {
  let removed = false;
  const networks = network === undefined ? {} : { [network]: {} };
  return (args) => {
    if (args[0] === "container" && args[1] === "rm" && args.includes(DB_CONTAINER)) {
      removed = true;
      return { exitCode: 0 };
    }
    if (!removed && args[0] === "container" && args[1] === "inspect" && args[2] === DB_CONTAINER) {
      return {
        stdout: [JSON.stringify([{ State: state, NetworkSettings: { Networks: networks } }])],
      };
    }
    if (!removed && args[0] === "create" && containerNameFromCreateArgs(args) === DB_CONTAINER) {
      return {
        exitCode: 125,
        stderr: [`Conflict. The container name "/${DB_CONTAINER}" is already in use`],
      };
    }
    return base(args);
  };
}

/** The project's other services are up: `docker ps` lists them by the project label. */
function otherServicesRunningRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) =>
    args[0] === "ps"
      ? { stdout: ["a1b2c3\tsupabase_auth_test\t", "d4e5f6\tsupabase_rest_test\t"] }
      : base(args);
}

function containerRemovals(
  spawned: ReadonlyArray<SpawnRecord>,
): ReadonlyArray<ReadonlyArray<string>> {
  return spawned.filter((s) => s.args[0] === "container" && s.args[1] === "rm").map((s) => s.args);
}

type DbProbePath = "Engine API" | "container CLI";

/**
 * Makes the chosen probe path the only one that can see the left-behind container: the Engine
 * row leaves the container CLI answering "no such container", so only the Engine answer can
 * trigger the stopped-container handling.
 */
function leftBehindDbProbe(probe: DbProbePath, status: string) {
  const state = { Running: false, Status: status };
  return probe === "Engine API"
    ? {
        route: defaultRoute(),
        engine: Layer.succeed(LocalDockerEngine, {
          inspectContainer: () => Effect.succeedSome({ exists: true, running: false, status }),
        }),
      }
    : { route: leftBehindDbRoute(state, defaultRoute()), engine: undefined };
}

/**
 * Makes `isLocalDbRunning`'s pre-bring-up `container inspect` fail for a reason other than
 * "no such container" — simulates an unreachable Docker daemon during the running-check, which
 * is propagated rather than treated as "not running".
 */
function runningCheckFailsRoute(
  base: (args: ReadonlyArray<string>) => RouteResult,
): (args: ReadonlyArray<string>) => RouteResult {
  return (args) => {
    if (args[0] === "container" && args[1] === "inspect") {
      return { exitCode: 1, stderr: ["Error: cannot connect to the Docker daemon"] };
    }
    return base(args);
  };
}

function alwaysReadyHttpClient() {
  const calls: Array<{ readonly method: string; readonly url: string }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      calls.push({ method: request.method, url: request.url });
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
      );
    }),
  );
  return { layer, calls };
}

/** Setup never calls `exec`/`query` directly — its schema init is three one-shot `DockerRun` jobs instead. */
function fakeDbSession(findingRows: ReadonlyArray<Record<string, unknown>> = []) {
  const calls: Array<{ kind: "exec" | "query"; sql: string }> = [];
  const session: DbSession = {
    exec: (sql) =>
      Effect.sync(() => {
        calls.push({ kind: "exec", sql });
      }),
    query: (sql) =>
      Effect.sync(() => {
        calls.push({ kind: "query", sql });
        return sql.startsWith("select l.*") ? findingRows : [];
      }),
    execBatch: (statements) => sequentialExecBatch(session)(statements),
    extensionExists: () => Effect.succeed(false),
    copyToCsv: () => Effect.succeed(new Uint8Array()),
    queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
  };
  return { session, calls };
}

const tempRoot = useTempWorkdir("supabase-db-start-int-");

const writeProjectFile = Effect.fnUntraced(function* (
  workdir: string,
  name: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
  yield* fs.writeFileString(path.join(workdir, "supabase", name), contents);
});

interface SetupOpts {
  readonly format?: OutputFormat;
  readonly route?: (args: ReadonlyArray<string>) => RouteResult;
  readonly running?: boolean;
  readonly runningFails?: boolean;
  readonly configContents?: string;
  readonly projectEnvContents?: string;
  readonly skipConfig?: boolean;
  readonly workdir?: string;
  /** The `SUPABASE_PROJECT_ID` the db state probe resolves; defaults to `mockCommandSettings`' own. */
  readonly projectId?: Option.Option<string>;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly networkId?: string;
  /** `--experimental`/`SUPABASE_EXPERIMENTAL`. Defaults to `false`. */
  readonly experimental?: boolean;
  /** `--debug`. Defaults to `false`. */
  readonly debug?: boolean;
  /** Number of consecutive `DbConnection.connect` attempts that fail, from `connectFailuresStartAt`. */
  readonly connectFailures?: number;
  /** 1-based attempt number of the first failing connect. Attempt 1 is the Postgres readiness probe. Defaults to 1. */
  readonly connectFailuresStartAt?: number;
  /** Whether the mocked connect failures are dial-level (`retryable`). Defaults to `true`. */
  readonly connectFailuresRetryable?: boolean;
  /** Record catalog apply targets instead of the default noop. */
  readonly recordCatalog?: boolean;
  /** Fail catalog setup after the database has been created. */
  readonly catalogFails?: boolean;
  /** Splinter rows the fake database returns to a security check read. */
  readonly findingRows?: ReadonlyArray<Record<string, unknown>>;
  /** Migration files written under `supabase/migrations`. */
  readonly migrations?: Readonly<Record<string, string>>;
  /** `--stack`. */
  readonly stack?: string;
}

function setup(opts: SetupOpts = {}) {
  const catalogApplied: Array<{ readonly serviceCount: number }> = [];
  const workdir = opts.workdir ?? tempRoot.current;
  const projectFiles = Layer.effectDiscard(
    Effect.gen(function* () {
      if (opts.skipConfig === true) return;
      yield* writeProjectFile(
        workdir,
        "config.toml",
        opts.configContents ?? 'project_id = "test"\n',
      );
      if (opts.projectEnvContents !== undefined) {
        yield* writeProjectFile(workdir, ".env", opts.projectEnvContents);
      }
      if (opts.migrations !== undefined) {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${workdir}/supabase/migrations`, { recursive: true });
        for (const [name, contents] of Object.entries(opts.migrations)) {
          yield* writeProjectFile(workdir, `migrations/${name}`, contents);
        }
      }
    }),
  ).pipe(Layer.provide([Platform.layer, Platform.cryptoLayer]));
  const out = mockOutput({ format: opts.format ?? "text" });
  const http = alwaysReadyHttpClient();
  const telemetry = mockTelemetryStateTracked();
  const cliSettings = mockCommandSettings({
    workdir,
    projectId: opts.projectId,
    ...(opts.stack === undefined ? {} : { stack: opts.stack }),
  });
  const baseRoute = opts.route ?? defaultRoute();
  const route =
    opts.running === true
      ? alreadyRunningRoute(baseRoute)
      : opts.runningFails === true
        ? runningCheckFailsRoute(baseRoute)
        : baseRoute;
  const child = mockContainerCliSpawner(route);
  const dbSession = fakeDbSession(opts.findingRows);

  let connectAttempts = 0;
  const connectFailures = opts.connectFailures ?? 0;
  const connectFailuresStartAt = opts.connectFailuresStartAt ?? 1;
  const dbConnection = Layer.succeed(DbConnection, {
    connect: () =>
      Effect.suspend(() => {
        connectAttempts += 1;
        if (
          connectAttempts >= connectFailuresStartAt &&
          connectAttempts < connectFailuresStartAt + connectFailures
        ) {
          return Effect.fail(
            new DbConnectError({
              message:
                "failed to connect to postgres: failed to connect to `host=127.0.0.1 user=postgres database=postgres`: connect ECONNREFUSED 127.0.0.1:54322",
              ...(opts.connectFailuresRetryable === false ? {} : { retryable: true }),
            }),
          );
        }
        return Effect.succeed(dbSession.session);
      }),
  });

  const unusedStackApi = Layer.succeed(StackApi, {
    create: () => Effect.die("unused"),
    open: () => Effect.die("unused"),
    discover: () => Effect.die("unused"),
    find: () => Effect.die("unused"),
    findDeleted: () => Effect.die("unused"),
  });

  const layer = Layer.mergeAll(
    Platform.layer,
    Platform.cryptoLayer,
    out.layer,
    configValuesLayer({ output: out.layer }),
    cliSettings,
    telemetry.layer,
    child.layer,
    mockLocalDockerEngineUnavailableLayer,
    http.layer,
    dbConnection,
    unusedStackApi,
    dockerRunLayer.pipe(Layer.provide(child.layer), Layer.provide(mockProcessControl().layer)),
    mockProcessControl().layer,
    mockRuntimeInfo({ platform: opts.platform ?? "linux", cwd: opts.cwd ?? workdir }),
    Layer.succeed(
      NetworkIdFlag,
      opts.networkId === undefined ? Option.none() : Option.some(opts.networkId),
    ),
    Layer.succeed(CliArgs, { args: ["db", "start"] }),
    Layer.succeed(ExperimentalFlag, opts.experimental ?? false),
    Layer.succeed(DebugFlag, opts.debug ?? false),
    Layer.succeed(StackCatalogSetup, {
      apply: (input) =>
        opts.catalogFails === true
          ? Effect.fail(new StackCatalogSetupError({ message: "catalog setup failed" }))
          : Effect.sync(() => {
              catalogApplied.push({ serviceCount: input.target.databaseServices.length });
            }),
    }),
  ).pipe(Layer.provide(projectFiles));
  return {
    layer,
    out,
    telemetry,
    child,
    dbSession,
    catalogApplied,
    httpCalls: http.calls,
    get connectAttempts() {
      return connectAttempts;
    },
  };
}

const currentBranchPath = Effect.fnUntraced(function* (workdir: string) {
  const path = yield* Path.Path;
  return path.join(workdir, "supabase", ".branches", "_current_branch");
});

const readCurrentBranch = (workdir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(yield* currentBranchPath(workdir));
  }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));

const currentBranchExists = (workdir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.exists(yield* currentBranchPath(workdir));
  }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));

describe("db start", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("reports an already-running database without starting a container", () => {
    const { layer, out, telemetry, child } = setup({ running: true });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(out.stderrText).toContain("Postgres database is already running.");
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      expect(telemetry.flushed).toBe(true);
      expect(yield* currentBranchExists(tempRoot.current)).toBe(false);
    });
  });

  it.effect(
    "reports an already-running database from the direct Engine-API answer without touching the container CLI",
    () => {
      const { layer, out, child } = setup({});
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              Layer.succeed(LocalDockerEngine, {
                inspectContainer: () =>
                  Effect.succeedSome({ exists: true, running: true, status: "running" }),
              }),
            ),
          ),
        );
        expect(out.stderrText).toContain("Postgres database is already running.");
        expect(child.spawned).toEqual([]);
      });
    },
  );

  it.effect(
    "leaves a running db container alone when docker inspect reports State.Running true",
    () => {
      const { layer, out, child } = setup({
        route: leftBehindDbRoute({ Running: true, Status: "running" }, defaultRoute()),
        projectId: DB_PROJECT_ID,
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Postgres database is already running.");
        expect(containerRemovals(child.spawned)).toEqual([]);
        expect(createArgs(child.spawned)).toBeUndefined();
      });
    },
  );

  describe("a db container that exists but is not running", () => {
    beforeEach(() => {
      vi.stubEnv("BITBUCKET_CLONE_DIR", undefined);
    });

    it.effect.each([
      ["Engine API", "exited"],
      ["container CLI", "exited"],
      ["Engine API", "created"],
      ["container CLI", "created"],
    ] as const)(
      "removes only the %s-reported %s db container and brings it back up",
      ([probe, status]) => {
        const { route, engine } = leftBehindDbProbe(probe, status);
        const { layer, out, child } = setup({ route, projectId: DB_PROJECT_ID });
        return Effect.gen(function* () {
          yield* dbStart(DEFAULT_FLAGS).pipe(
            Effect.provide(engine === undefined ? layer : Layer.mergeAll(layer, engine)),
          );
          expect(out.stderrText).not.toContain("already running");
          expect(out.stderrText).toContain("Starting database");
          expect(containerRemovals(child.spawned)).toEqual([
            ["container", "rm", "-f", DB_CONTAINER],
          ]);
          expect(volumeRemovals(child.spawned)).toEqual([]);
          expect(rollbackWasAttempted(child.spawned)).toBe(false);
          expect(containerNameFromCreateArgs(createArgs(child.spawned) ?? [])).toBe(DB_CONTAINER);
          expect(dbSetupJobCalls(child.spawned)).toHaveLength(0);
          expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
        }).pipe(withEmptyConfigEnv);
      },
    );

    it.effect("brings a stopped db container back up on its network", () => {
      const { layer, child } = setup({
        route: leftBehindDbRoute({ Running: false, Status: "exited" }, defaultRoute(), "local-net"),
        projectId: DB_PROJECT_ID,
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        const args = createArgs(child.spawned);
        const networkIndex = args?.indexOf("--network") ?? -1;
        expect(args?.[networkIndex + 1]).toBe("local-net");
      }).pipe(withEmptyConfigEnv);
    });

    it.effect.each(["Engine API", "container CLI"] as const)(
      "inside Bitbucket Pipelines the %s-reported stopped container fails with a supabase stop suggestion and is left in place",
      (probe) => {
        const { route, engine } = leftBehindDbProbe(probe, "exited");
        const { layer, out, child } = setup({
          route,
          projectId: DB_PROJECT_ID,
          projectEnvContents: BITBUCKET_ENV,
        });
        return Effect.gen(function* () {
          const error = yield* dbStart(DEFAULT_FLAGS).pipe(
            Effect.provide(engine === undefined ? layer : Layer.mergeAll(layer, engine)),
            Effect.flip,
          );
          expect(error).toMatchObject({
            _tag: "StatusDbNotRunningError",
            message: `${DB_CONTAINER} container is not running: exited`,
            suggestion: expect.stringContaining("supabase stop"),
          });
          expect(out.stderrText).not.toContain("already running");
          expect(containerRemovals(child.spawned)).toEqual([]);
          expect(volumeRemovals(child.spawned)).toEqual([]);
          expect(createArgs(child.spawned)).toBeUndefined();
          expect(yield* currentBranchExists(tempRoot.current)).toBe(false);
        });
      },
    );

    it.effect.each(["Engine API", "container CLI"] as const)(
      "--from-backup against the %s-reported stopped container fails before removing anything",
      (probe) => {
        const { route, engine } = leftBehindDbProbe(probe, "exited");
        const { layer, child } = setup({ route, projectId: DB_PROJECT_ID });
        return Effect.gen(function* () {
          const error = yield* dbStart(flags("/abs/host/backup.sql")).pipe(
            Effect.provide(engine === undefined ? layer : Layer.mergeAll(layer, engine)),
            Effect.flip,
          );
          expect(error).toMatchObject({
            _tag: "StartBackupVolumeExistsError",
            message: "backup volume already exists",
            suggestion: expect.stringContaining("supabase stop --no-backup"),
          });
          expect(teardownCommands(child.spawned)).toEqual([]);
          expect(createArgs(child.spawned)).toBeUndefined();
          expect(yield* currentBranchExists(tempRoot.current)).toBe(false);
        }).pipe(withEmptyConfigEnv);
      },
    );

    for (const [probe, route, outcome, volumeRemoval] of [
      [
        "initialised",
        (base: ReturnType<typeof defaultRoute>) => base,
        "removes only the db container and unused networks",
        [],
      ],
      [
        "uninitialised",
        uninitialisedDataDirRoute,
        "removes only the db container, its volume and unused networks",
        [`volume rm -f ${DB_CONTAINER}`],
      ],
    ] as const) {
      it.effect(
        `a failed bring-up over a stopped db container on an ${probe} data directory ${outcome}, leaving the project's running services alone`,
        () => {
          const { layer, child } = setup({
            route: route(
              dbStartFailsRoute(
                otherServicesRunningRoute(
                  leftBehindDbRoute({ Running: false, Status: "exited" }, defaultRoute()),
                ),
              ),
            ),
            projectId: DB_PROJECT_ID,
          });
          return Effect.gen(function* () {
            const error = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
            expect(error).toBeInstanceOf(ContainerStartError);
            // The first removal recovers the stopped container; the second is the rollback of
            // the replacement that failed to start.
            expect(teardownCommands(child.spawned)).toEqual([
              `container rm -f ${DB_CONTAINER}`,
              `container rm -f ${DB_CONTAINER}`,
              ...volumeRemoval,
              "network prune --force --filter label=com.supabase.cli.project=test",
            ]);
            expect(yield* currentBranchExists(tempRoot.current)).toBe(false);
          }).pipe(withEmptyConfigEnv);
        },
      );
    }

    it.effect("an empty BITBUCKET_CLONE_DIR does not count as Bitbucket Pipelines", () => {
      const { route } = leftBehindDbProbe("container CLI", "exited");
      const { layer, child } = setup({
        route,
        projectId: DB_PROJECT_ID,
        projectEnvContents: "BITBUCKET_CLONE_DIR=\n",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(containerRemovals(child.spawned)).toEqual([["container", "rm", "-f", DB_CONTAINER]]);
        expect(createArgs(child.spawned)).not.toBeUndefined();
      }).pipe(withEmptyConfigEnv);
    });

    it.effect("starts normally inside Bitbucket Pipelines when no db container exists", () => {
      const { layer, out, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        projectEnvContents: BITBUCKET_ENV,
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Starting database");
        expect(containerRemovals(child.spawned)).toEqual([]);
        expect(createArgs(child.spawned)).not.toBeUndefined();
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    });
  });

  it.effect(
    "starts the database on a fresh volume: creates the container, runs the SetupLocalDatabase-equivalent pipeline, and writes _current_branch",
    () => {
      const { layer, out, child, httpCalls } = setup({ route: freshVolumeRoute(defaultRoute()) });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Starting database...\n");
        expect(out.stderrText).not.toContain("Starting database from backup...");
        expect(createArgs(child.spawned)).not.toBeUndefined();
        expect(out.stderrText).toContain("Initialising schema...");
        // Default config: realtime, storage, and auth are all enabled.
        expect(dbSetupJobCalls(child.spawned)).toHaveLength(3);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
        expect(out.stderrText).not.toContain("Finished");
        assertPermissionDrift({ command: "db start", requests: httpCalls, exact: true });
      });
    },
  );

  it.live(
    "fresh volume: retries the host connect while the published port is not yet reachable (#6136)",
    () => {
      const s = setup({
        route: freshVolumeRoute(defaultRoute()),
        connectFailuresStartAt: 2,
        connectFailures: 2,
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(s.layer));
        expect(s.connectAttempts).toBe(4);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    },
    15_000,
  );

  it.effect("fresh volume: a non-dial connect failure is not retried", () => {
    const s = setup({
      route: freshVolumeRoute(defaultRoute()),
      connectFailuresStartAt: 2,
      connectFailures: 1,
      connectFailuresRetryable: false,
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(s.layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(s.connectAttempts).toBe(2);
    });
  });

  it.effect(
    "a fresh volume with realtime disabled skips the realtime migrate job AND never attempts JWKS resolution",
    () => {
      // globalThis.fetch is stubbed to fail so any JWKS resolution attempt would blow up the
      // test.
      const previousFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(() => Promise.reject(new Error("ECONNREFUSED")), {
        preconnect: previousFetch.preconnect,
      });
      const { layer, child } = setup({
        configContents:
          'project_id = "test"\n[realtime]\nenabled = false\n[auth.third_party.firebase]\nenabled = true\nproject_id = "fb-project"\n',
        route: freshVolumeRoute(defaultRoute()),
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        // Default config: storage and auth stay enabled — only the realtime job is skipped.
        expect(dbSetupJobCalls(child.spawned)).toHaveLength(2);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
      );
    },
  );

  it.effect(
    "a fresh volume with realtime enabled fails with a typed error when JWKS resolution fails",
    () => {
      const previousFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(() => Promise.reject(new Error("ECONNREFUSED")), {
        preconnect: previousFetch.preconnect,
      });
      const { layer, child } = setup({
        configContents:
          'project_id = "test"\n[auth.third_party.firebase]\nenabled = true\nproject_id = "fb-project"\n',
        route: freshVolumeRoute(defaultRoute()),
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("DbConfigLoadError");
        }
        // The container is already created/healthy by the time JWKS resolution runs, so the
        // rollback still removes it.
        expect(rollbackWasAttempted(child.spawned)).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = previousFetch;
          }),
        ),
      );
    },
  );

  it.effect(
    "restarts against an existing volume: skips the SetupLocalDatabase-equivalent pipeline but still writes _current_branch",
    () => {
      const { layer, out, child, dbSession } = setup();
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Starting database from backup...\n");
        expect(out.stderrText).not.toContain("Initialising schema...");
        expect(dbSetupJobCalls(child.spawned)).toHaveLength(0);
        // The only SQL on this path is the Webhooks convergence, which finds no migration
        // owning pg_net (webhooks disabled) and drops it.
        expect(dbSession.calls.some((call) => call.sql.includes(PG_NET_CREATE_FINGERPRINT))).toBe(
          false,
        );
        expect(dbSession.calls.some((call) => call.sql.includes(PG_NET_DROP_FINGERPRINT))).toBe(
          true,
        );
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    },
  );

  it.effect("installs pg_net on an existing volume from effective Webhooks config", () => {
    const { layer, out, child, dbSession } = setup({
      configContents: 'project_id = "test"\n[experimental.webhooks]\nenabled = false\n',
      projectEnvContents: "SUPABASE_EXPERIMENTAL_WEBHOOKS_ENABLED=true\n",
    });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(out.stderrText).not.toContain("Initialising schema...");
      expect(dbSetupJobCalls(child.spawned)).toHaveLength(0);
      expect(
        dbSession.calls.filter(
          (call) => call.kind === "exec" && call.sql.includes(PG_NET_CREATE_FINGERPRINT),
        ),
      ).toHaveLength(1);
    });
  });

  it.effect(
    "--from-backup on a fresh volume: uses the restore entrypoint, binds the backup file, and skips the SetupLocalDatabase-equivalent pipeline entirely",
    () => {
      const { layer, child } = setup({ route: freshVolumeRoute(defaultRoute()) });
      return Effect.gen(function* () {
        yield* dbStart(flags("/abs/host/backup.sql")).pipe(Effect.provide(layer));
        const args = createArgs(child.spawned);
        expect(args).not.toBeUndefined();
        const script = args?.[(args?.indexOf("-c") ?? -1) + 1];
        expect(script).toContain("/docker-entrypoint-initdb.d/migrate.sh");
        expect(bindsFromCreateArgs(args ?? [])).toContain(
          "/abs/host/backup.sql:/etc/backup.sql:ro",
        );
        expect(dbSetupJobCalls(child.spawned)).toHaveLength(0);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    },
  );

  it.effect(
    '--from-backup against an existing volume fails with "backup volume already exists" and rolls back without creating a container',
    () => {
      const { layer, child } = setup();
      return Effect.gen(function* () {
        const error = yield* dbStart(flags("/abs/host/backup.sql")).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        expect(error).toMatchObject({
          _tag: "StartBackupVolumeExistsError",
          message: "backup volume already exists",
          suggestion: expect.stringContaining("supabase stop --no-backup"),
        });
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
        // The rollback must never remove the volume this guard detected.
        expect(rollbackWasAttempted(child.spawned)).toBe(true);
        expect(volumeRemovals(child.spawned)).toEqual([]);
      });
    },
  );

  it.effect(
    "an existing volume initialised by a different Postgres major fails without starting Postgres or removing the volume",
    () => {
      const base = defaultRoute();
      return Effect.gen(function* () {
        const pgVersionTar = yield* Effect.promise(() =>
          new Bun.Archive({ PG_VERSION: "15\n" }).bytes(),
        );
        const { layer, child } = setup({
          configContents: 'project_id = "test"\n[db]\nmajor_version = 17\n',
          route: (args) =>
            args[0] === "cp" && args[1]?.endsWith(":/var/lib/postgresql/data/PG_VERSION")
              ? { stdoutBytes: pgVersionTar }
              : base(args),
        });

        const error = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toMatchObject({
          _tag: "StartPostgresMajorMismatchError",
          message:
            "The local database was initialized by Postgres 15, but this project now runs Postgres 17.",
          suggestion: expect.stringContaining("supabase stop --no-backup"),
        });
        expect(child.spawned.some((s) => s.args[0] === "start")).toBe(false);
        expect(rollbackWasAttempted(child.spawned)).toBe(true);
        expect(volumeRemovals(child.spawned)).toEqual([]);
      });
    },
  );

  it.effect("resolves a relative --from-backup against the caller cwd, not the workdir", () => {
    const { layer, child, httpCalls } = setup({
      route: freshVolumeRoute(defaultRoute()),
      cwd: "/caller/here",
    });
    return Effect.gen(function* () {
      yield* dbStart(flags("dump.sql")).pipe(Effect.provide(layer));
      const args = createArgs(child.spawned);
      expect(bindsFromCreateArgs(args ?? [])).toContain("/caller/here/dump.sql:/etc/backup.sql:ro");
      assertPermissionDrift({
        command: "db start",
        activeFlags: { "from-backup": true },
        requests: httpCalls,
        exact: true,
      });
    });
  });

  it.effect("treats an empty --from-backup as a normal no-backup start", () => {
    const { layer, child } = setup({ route: freshVolumeRoute(defaultRoute()) });
    return Effect.gen(function* () {
      yield* dbStart(flags("")).pipe(Effect.provide(layer));
      const args = createArgs(child.spawned);
      expect(bindsFromCreateArgs(args ?? []).some((b) => b.endsWith(":/etc/backup.sql:ro"))).toBe(
        false,
      );
    });
  });

  it.effect("emits the health-start flags on a supported engine", () => {
    const base = freshVolumeRoute(defaultRoute());
    const { layer, child } = setup({
      route: (args) => (args[0] === "version" ? { stdout: ["1.44 1.44 1.56"] } : base(args)),
    });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(createArgs(child.spawned)).toContain("--health-start-interval");
    });
  });

  it.effect("starts when Docker's health check cannot exec but the host can connect", () => {
    const s = setup({ route: execFailedHealthRoute(freshVolumeRoute(defaultRoute())) });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(s.layer));
      expect(s.connectAttempts).toBeGreaterThan(0);
      expect(rollbackWasAttempted(s.child.spawned)).toBe(false);
      expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
    });
  });

  it.effect("waits for Docker's first health verdict once the database accepts connections", () => {
    const settleStarted = Deferred.makeUnsafe<void>();
    const settleDone = Deferred.makeUnsafe<void>();
    const base = freshVolumeRoute(defaultRoute());
    let inspectsAfterConnect = 0;
    const s = setup({
      route: (args) => {
        const result = base(args);
        const isDbInspect =
          args[0] === "container" &&
          args[1] === "inspect" &&
          result.stdout?.[0] === HEALTHY_STATE &&
          s.connectAttempts > 0;
        if (!isDbInspect) return result;
        inspectsAfterConnect += 1;
        Deferred.doneUnsafe(settleStarted, Effect.void);
        if (inspectsAfterConnect < 3) return { stdout: [STARTING_STATE] };
        Deferred.doneUnsafe(settleDone, Effect.void);
        return result;
      },
    });
    return Effect.gen(function* () {
      const fiber = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(s.layer),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.raceFirst(Deferred.await(settleStarted), Fiber.await(fiber));
      // Small steps: the settle's own 15s cap must stay far away however many scheduler turns
      // each poll needs before it registers its next sleep.
      while (fiber.pollUnsafe() === undefined && !(yield* Deferred.isDone(settleDone))) {
        yield* TestClock.adjust("100 millis");
      }
      const exit = yield* Fiber.await(fiber);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(inspectsAfterConnect).toBe(3);
    });
  });

  it.live("a health-check timeout without --from-backup fails the command and rolls back", () => {
    // `db.health_timeout` (unlike the generic 30s `serviceTimeout` every other service waits on)
    // is a real config.toml-configurable seam — this keeps the scenario fast instead of waiting
    // out the real 2m default.
    const { layer, child } = setup({
      configContents: 'project_id = "test"\n[db]\nhealth_timeout = "1s"\n',
      route: freshVolumeRoute(defaultRoute()),
      connectFailures: Number.POSITIVE_INFINITY,
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(rollbackWasAttempted(child.spawned)).toBe(true);
      // This run's fresh volume means the rollback removes it too — the "backup volume already
      // exists" test above covers the non-removing case.
      expect(volumeRemovals(child.spawned)).toEqual([["volume", "rm", "-f", DB_CONTAINER]]);
      expect(yield* currentBranchExists(tempRoot.current)).toBe(false);
    });
  });

  it.live(
    "honors a SUPABASE_DEBUG set only in the project .env: the rollback's Pruned network report fires without --debug",
    () => {
      // A shell SUPABASE_DEBUG (even "false") would suppress the project .env value, so clear
      // it first.
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[db]\nhealth_timeout = "1s"\n',
        route: freshVolumeRoute(defaultRoute()),
        connectFailures: Number.POSITIVE_INFINITY,
        projectEnvContents: "SUPABASE_DEBUG=true\n",
      });
      // This log write goes straight to the real process stderr, never the mocked Output
      // service, so intercept it directly.
      const writes: Array<string> = [];
      const originalWrite = globalThis.process.stderr.write.bind(globalThis.process.stderr);
      globalThis.process.stderr.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof globalThis.process.stderr.write;
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(rollbackWasAttempted(child.spawned)).toBe(true);
        expect(writes.some((chunk) => chunk.includes("Pruned network:"))).toBe(true);
      }).pipe(
        withEmptyConfigEnv,
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.process.stderr.write = originalWrite;
          }),
        ),
      );
    },
  );

  it.live(
    "a health-check timeout WITH --from-backup is swallowed: the command still succeeds and writes _current_branch",
    () => {
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[db]\nhealth_timeout = "1s"\n',
        route: freshVolumeRoute(defaultRoute()),
        connectFailures: Number.POSITIVE_INFINITY,
      });
      return Effect.gen(function* () {
        // The stderr log dump on timeout is covered by the shared health-check.ts suite; this
        // test only asserts the outcome specific to `--from-backup`.
        yield* dbStart(flags("/abs/host/backup.sql")).pipe(Effect.provide(layer));
        expect(rollbackWasAttempted(child.spawned)).toBe(false);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    },
  );

  describe("an existing volume whose Postgres data directory was never initialised", () => {
    it.effect("runs the schema setup pipeline as it does for a brand-new volume", () => {
      const { layer, out, child } = setup({ route: uninitialisedDataDirRoute(defaultRoute()) });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Initialising schema...");
        expect(dbSetupJobCalls(child.spawned)).toHaveLength(3);
        expect(volumeRemovals(child.spawned)).toEqual([]);
        expect(yield* readCurrentBranch(tempRoot.current)).toBe("main");
      });
    });

    for (const [probe, route, volumeRemoved] of [
      ["uninitialised", uninitialisedDataDirRoute, true],
      ["initialised", (base: ReturnType<typeof defaultRoute>) => base, false],
    ] as const) {
      const rollbackOutcome = volumeRemoved ? "and removes" : "without removing";
      const expectedVolumeRemovals = volumeRemoved ? [["volume", "rm", "-f", DB_CONTAINER]] : [];

      it.live(
        `rolls back ${rollbackOutcome} the volume when Postgres never becomes healthy on an ${probe} data directory`,
        () => {
          const { layer, child } = setup({
            configContents: 'project_id = "test"\n[db]\nhealth_timeout = "0s"\n',
            route: route(defaultRoute()),
            connectFailures: Number.POSITIVE_INFINITY,
          });
          return Effect.gen(function* () {
            const error = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
            expect(error).toBeInstanceOf(HealthCheckTimeoutError);
            expect(rollbackWasAttempted(child.spawned)).toBe(true);
            expect(volumeRemovals(child.spawned)).toEqual(expectedVolumeRemovals);
          });
        },
      );

      it.effect(
        `rolls back ${rollbackOutcome} the volume when docker start of Postgres fails on an ${probe} data directory`,
        () => {
          const { layer, child } = setup({ route: dbStartFailsRoute(route(defaultRoute())) });
          return Effect.gen(function* () {
            const error = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
            expect(error).toBeInstanceOf(ContainerStartError);
            expect(error).toMatchObject({
              message: expect.stringContaining(
                `failed to start docker container "${DB_CONTAINER}"`,
              ),
            });
            expect(rollbackWasAttempted(child.spawned)).toBe(true);
            expect(volumeRemovals(child.spawned)).toEqual(expectedVolumeRemovals);
          });
        },
      );
    }
  });

  describe("project lifecycle lock", () => {
    // `db start` holds the shared gate, so an exclusive probe reads `busy` while it is in flight.
    const lifecycleGateFile = Effect.fnUntraced(function* (workdir: string) {
      const path = yield* Path.Path;
      return path.join(workdir, ".supabase", "locks", "docker-lifecycle.lock");
    });
    const gateState = (gate: string) =>
      TestClock.withLive(
        holdExclusiveLock(gate, "0 millis", "probe").pipe(
          Effect.scoped,
          Effect.match({
            onSuccess: () => "free" as const,
            onFailure: (error) => (isLockBusy(error) ? ("busy" as const) : ("error" as const)),
          }),
        ),
      );

    for (const outcome of ["succeeds", "fails"] as const) {
      it.effect(
        `holds the lifecycle lock while the database comes up and releases it when the start ${outcome}`,
        () => {
          const { layer, dbSession } = setup({ route: freshVolumeRoute(defaultRoute()) });
          return Effect.gen(function* () {
            const gate = yield* lifecycleGateFile(tempRoot.current);
            const stateAtConnect: Array<"free" | "busy" | "error"> = [];
            const probingConnection = Layer.succeed(DbConnection, {
              connect: () =>
                gateState(gate).pipe(
                  Effect.flatMap((state) => {
                    stateAtConnect.push(state);
                    return outcome === "fails" && stateAtConnect.length > 1
                      ? Effect.fail(new DbConnectError({ message: "connection refused" }))
                      : Effect.succeed(dbSession.session);
                  }),
                ),
            });

            const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
              Effect.provide(Layer.mergeAll(layer, probingConnection)),
              Effect.exit,
            );

            expect(Exit.isSuccess(exit)).toBe(outcome === "succeeds");
            expect(stateAtConnect.length).toBeGreaterThan(1);
            expect(stateAtConnect.every((state) => state === "busy")).toBe(true);
            expect(yield* gateState(gate)).toBe("free");
          }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
        },
      );
    }
  });

  it.effect("proceeds with no config file (missing config is tolerated)", () => {
    const { layer, child } = setup({ skipConfig: true, route: freshVolumeRoute(defaultRoute()) });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(createArgs(child.spawned)).not.toBeUndefined();
    });
  });

  it.effect(
    "fails with a typed error on a malformed supabase/.env file, before any container is created",
    () => {
      const { layer, child } = setup({ projectEnvContents: "not a valid env line at all\n" });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("DbConfigLoadError");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect("fails fast on a malformed config.toml", () => {
    const { layer, child, telemetry } = setup({ configContents: 'project_id = "unterminated\n' });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to load config");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      expect(telemetry.flushed).toBe(true);
    });
  });

  it.effect(
    "rejects listen_address 127.0.0.1 before touching Docker, even when the db runs",
    () => {
      const { layer, child, out } = setup({
        configContents: '[local]\nlisten_address = "127.0.0.1"\n',
        running: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("127.0.0.1 only is not supported for Docker");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
        expect(out.stderrText).not.toContain("already running");
      });
    },
  );

  it.effect("fails fast on an undecryptable secret even when the db is already running", () => {
    const { layer, out } = setup({
      configContents: '[db]\nroot_key = "encrypted:anything"\n',
      running: true,
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse config: missing private key");
      }
      expect(out.stderrText).not.toContain("already running");
    });
  });

  it.effect(
    "--network-id forces the created network/container onto the override, not the generated network name",
    () => {
      const { layer, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        networkId: "custom-network",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(
          child.spawned.some((s) => s.args[0] === "network" && s.args.at(-1) === "custom-network"),
        ).toBe(true);
        const args = createArgs(child.spawned);
        const networkIndex = args?.indexOf("--network") ?? -1;
        expect(args?.[networkIndex + 1]).toBe("custom-network");
      });
    },
  );

  it.effect("falls back to SUPABASE_NETWORK_ID when --network-id is omitted", () => {
    const { layer, child } = setup({ route: freshVolumeRoute(defaultRoute()) });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(
        child.spawned.some((s) => s.args[0] === "network" && s.args.at(-1) === "env-network"),
      ).toBe(true);
      const args = createArgs(child.spawned);
      const networkIndex = args?.indexOf("--network") ?? -1;
      expect(args?.[networkIndex + 1]).toBe("env-network");
    }).pipe((body) => withConfigEnv({ SUPABASE_NETWORK_ID: "env-network" }, body));
  });

  it.effect(
    "an explicitly empty --network-id falls back to the generated network name, not a literal empty override",
    () => {
      const { layer, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        networkId: "",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(
          child.spawned.some(
            (s) => s.args[0] === "network" && s.args.at(-1) === "supabase_network_test",
          ),
        ).toBe(true);
        const args = createArgs(child.spawned);
        const networkIndex = args?.indexOf("--network") ?? -1;
        expect(args?.[networkIndex + 1]).toBe("supabase_network_test");
      }).pipe(withEmptyConfigEnv);
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_DB_HEALTH_TIMEOUT, before any container is created",
    () => {
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[db]\nhealth_timeout = "not-a-duration"\n',
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("DbConfigLoadError");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  // Config loading decodes every duration field unconditionally for every command, including
  // `db start`, even though it never starts GoTrue itself.
  it.effect.each([
    ["auth.email.max_frequency", '[auth.email]\nmax_frequency = "not-a-duration"\n'],
    ["auth.sms.max_frequency", '[auth.sms]\nmax_frequency = "not-a-duration"\n'],
    ["auth.sessions.timebox", '[auth.sessions]\ntimebox = "not-a-duration"\n'],
    [
      "auth.sessions.inactivity_timeout",
      '[auth.sessions]\ninactivity_timeout = "not-a-duration"\n',
    ],
    ["auth.mfa.phone.max_frequency", '[auth.mfa.phone]\nmax_frequency = "not-a-duration"\n'],
  ] as const)(
    "fails with a typed config error on a malformed %s, before any container is created",
    ([dottedFieldPath, tomlFragment]) => {
      const { layer, child } = setup({
        configContents: `project_id = "test"\n${tomlFragment}`,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("DbConfigLoadError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_AUTH_RATE_LIMIT_EMAIL_SENT override, before any container is created",
    () => {
      // auth.rate_limit has no enabled-gated validation — it's decoded unconditionally
      // regardless of auth.enabled or whether db start reads the field.
      const { layer, child } = setup({
        projectEnvContents: "SUPABASE_AUTH_RATE_LIMIT_EMAIL_SENT=bogus\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("auth.rate_limit");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  // Config loading decodes the entire config struct unconditionally in one pass, including
  // every field below, regardless of whether `db start` itself reads it.
  it.effect.each([
    ["edge_runtime.inspector_port", "SUPABASE_EDGE_RUNTIME_INSPECTOR_PORT", "not-a-port"],
    ["edge_runtime.policy", "SUPABASE_EDGE_RUNTIME_POLICY", "not-a-policy"],
    ["api.max_rows", "SUPABASE_API_MAX_ROWS", "not-a-uint"],
    ["storage.analytics.max_namespaces", "SUPABASE_STORAGE_ANALYTICS_MAX_NAMESPACES", "not-a-uint"],
    ["local_smtp.port", "SUPABASE_LOCAL_SMTP_PORT", "not-a-port"],
    ["analytics.port", "SUPABASE_ANALYTICS_PORT", "not-a-port"],
    ["db.pooler.pool_mode", "SUPABASE_DB_POOLER_POOL_MODE", "not-a-mode"],
    ["db.pooler.enabled", "SUPABASE_DB_POOLER_ENABLED", "not-a-bool"],
    ["auth.web3", "SUPABASE_AUTH_WEB3_SOLANA_ENABLED", "not-a-bool"],
    ["auth.oauth_server", "SUPABASE_AUTH_OAUTH_SERVER_ENABLED", "not-a-bool"],
    ["auth.third_party", "SUPABASE_AUTH_THIRD_PARTY_FIREBASE_ENABLED", "not-a-bool"],
    ["api.enabled", "SUPABASE_API_ENABLED", "not-a-bool"],
    ["storage.vector.enabled", "SUPABASE_STORAGE_VECTOR_ENABLED", "not-a-bool"],
  ] as const)(
    "fails with a typed config error on a malformed %s override, before any container is created",
    ([dottedFieldPath, envVar, envValue]) => {
      const { layer, child } = setup({ projectEnvContents: `${envVar}=${envValue}\n` });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect.each([
    ["realtime.ip_version", "SUPABASE_REALTIME_IP_VERSION", "IPv5"],
    ["realtime.max_header_length", "SUPABASE_REALTIME_MAX_HEADER_LENGTH", "not-a-uint"],
  ] as const)(
    "fails with a typed config error on a malformed %s override even when Postgres is already running",
    ([dottedFieldPath, envVar, envValue]) => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: `${envVar}=${envValue}\n`,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect.each([
    ["db.settings.max_connections", "SUPABASE_DB_SETTINGS_MAX_CONNECTIONS", "bogus"],
    ["db.settings.track_commit_timestamp", "SUPABASE_DB_SETTINGS_TRACK_COMMIT_TIMESTAMP", "bogus"],
  ] as const)(
    "fails with a typed config error on a malformed %s override even when Postgres is already running",
    ([dottedFieldPath, envVar, envValue]) => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: `${envVar}=${envValue}\n`,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_STORAGE_ENABLED override even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: "SUPABASE_STORAGE_ENABLED=not-a-bool\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("storage.enabled");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect.each([
    ["edge_runtime.enabled", "SUPABASE_EDGE_RUNTIME_ENABLED", "not-a-bool"],
    ["db.network_restrictions.enabled", "SUPABASE_DB_NETWORK_RESTRICTIONS_ENABLED", "not-a-bool"],
    ["studio.enabled", "SUPABASE_STUDIO_ENABLED", "not-a-bool"],
    ["local_smtp.enabled", "SUPABASE_LOCAL_SMTP_ENABLED", "not-a-bool"],
  ] as const)(
    "fails with a typed config error on a malformed %s override even when Postgres is already running",
    ([dottedFieldPath, envVar, envValue]) => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: `${envVar}=${envValue}\n`,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_STUDIO_API_URL override even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: "SUPABASE_STUDIO_API_URL=http://[::1\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("DbConfigLoadError");
          expect(message).toContain("Invalid config for studio.api_url");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error when local_smtp is enabled with a zero port even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        running: true,
        configContents: 'project_id = "test"\n[local_smtp]\nenabled = true\nport = 0\n',
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("DbConfigLoadError");
          expect(message).toContain("Missing required field in config: local_smtp.port");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_AUTH_JWT_EXPIRY override even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: "SUPABASE_AUTH_JWT_EXPIRY=not-a-uint\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("auth.jwt_expiry");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "fails with a typed config error on a malformed SUPABASE_API_PORT override even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: "SUPABASE_API_PORT=not-a-port\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("api.port");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect.each([
    ["auth.enable_signup", "SUPABASE_AUTH_ENABLE_SIGNUP", "not-a-bool"],
    ["auth.enable_anonymous_sign_ins", "SUPABASE_AUTH_ENABLE_ANONYMOUS_SIGN_INS", "not-a-bool"],
    [
      "auth.enable_refresh_token_rotation",
      "SUPABASE_AUTH_ENABLE_REFRESH_TOKEN_ROTATION",
      "not-a-bool",
    ],
    [
      "auth.refresh_token_reuse_interval",
      "SUPABASE_AUTH_REFRESH_TOKEN_REUSE_INTERVAL",
      "not-a-uint",
    ],
    ["auth.enable_manual_linking", "SUPABASE_AUTH_ENABLE_MANUAL_LINKING", "not-a-bool"],
    ["auth.minimum_password_length", "SUPABASE_AUTH_MINIMUM_PASSWORD_LENGTH", "not-a-uint"],
    ["auth.password_requirements", "SUPABASE_AUTH_PASSWORD_REQUIREMENTS", "not-a-requirement"],
  ] as const)(
    "fails with a typed config error on a malformed %s override even when Postgres is already running",
    ([dottedFieldPath, envVar, envValue]) => {
      const { layer, child } = setup({
        running: true,
        projectEnvContents: `${envVar}=${envValue}\n`,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain(dottedFieldPath);
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect("fails on an invalid auth.passkey.enabled even when auth is disabled", () => {
    // auth.passkey has no @supabase/config schema, so the malformed value must live in
    // config.toml directly — an env override would never reach the raw-document read that
    // decodes it.
    const { layer, child } = setup({
      configContents:
        'project_id = "test"\n[auth]\nenabled = false\n[auth.passkey]\nenabled = "bad"\n',
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("CliConfigValueError");
        expect(message).toContain("auth.passkey");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
    });
  });

  it.effect("fails on an invalid auth.external.<custom>.enabled even when auth is disabled", () => {
    // auth.external is a dynamic provider map; an unmodeled key like "custom" is silently
    // dropped by @supabase/config's schema, so the malformed value must live in config.toml
    // directly.
    const { layer, child } = setup({
      configContents:
        'project_id = "test"\n[auth]\nenabled = false\n[auth.external.custom]\nenabled = "bad"\n',
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("CliConfigValueError");
        expect(message).toContain("auth.external");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
    });
  });

  it.effect("fails on a malformed SUPABASE_AUTH_HOOK_SEND_EMAIL_ENABLED override", () => {
    // The [auth.hook.send_email] section must be present for the env override to reach the
    // decode — an absent section decodes a schema default that erases the presence signal
    // the override needs.
    const { layer, child } = setup({
      configContents: 'project_id = "test"\n[auth.hook.send_email]\nenabled = false\n',
      projectEnvContents: "SUPABASE_AUTH_HOOK_SEND_EMAIL_ENABLED=bogus\n",
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("CliConfigValueError");
        expect(message).toContain("auth.hook");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
    });
  });

  it.effect(
    "fails on a malformed SUPABASE_AUTH_EMAIL_SMTP_PORT override even when auth is disabled",
    () => {
      // [auth.email.smtp] must be present in config.toml for the env override to reach the
      // decode.
      const { layer, child } = setup({
        configContents:
          'project_id = "test"\n[auth]\nenabled = false\n[auth.email.smtp]\nhost = "smtp.example.com"\n',
        projectEnvContents: "SUPABASE_AUTH_EMAIL_SMTP_PORT=bogus\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("auth.email.smtp");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "ignores SUPABASE_AUTH_EMAIL_SMTP_PORT when [auth.email.smtp] is absent from config.toml",
    () => {
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[auth]\nenabled = false\n',
        route: freshVolumeRoute(defaultRoute()),
        projectEnvContents: "SUPABASE_AUTH_EMAIL_SMTP_PORT=bogus\n",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(createArgs(child.spawned)).not.toBeUndefined();
      });
    },
  );

  it.effect("fails on a malformed SUPABASE_STORAGE_IMAGE_TRANSFORMATION_ENABLED override", () => {
    // [storage.image_transformation] must be present in config.toml for the env override to
    // reach the decode.
    const { layer, child } = setup({
      configContents: 'project_id = "test"\n[storage.image_transformation]\nenabled = true\n',
      projectEnvContents: "SUPABASE_STORAGE_IMAGE_TRANSFORMATION_ENABLED=bogus\n",
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("CliConfigValueError");
        expect(message).toContain("storage.image_transformation.enabled");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
    });
  });

  it.effect(
    "ignores SUPABASE_STORAGE_IMAGE_TRANSFORMATION_ENABLED when [storage.image_transformation] is absent from config.toml",
    () => {
      const { layer, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        projectEnvContents: "SUPABASE_STORAGE_IMAGE_TRANSFORMATION_ENABLED=bogus\n",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(createArgs(child.spawned)).not.toBeUndefined();
      });
    },
  );

  it.effect("fails on a malformed SUPABASE_DB_SSL_ENFORCEMENT_ENABLED override", () => {
    // [db.ssl_enforcement] must be present in config.toml for the env override to reach the
    // decode (a presence-gated pointer field, unlike the plain-bool db.network_restrictions.enabled).
    const { layer, child } = setup({
      configContents: 'project_id = "test"\n[db.ssl_enforcement]\nenabled = true\n',
      projectEnvContents: "SUPABASE_DB_SSL_ENFORCEMENT_ENABLED=bogus\n",
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("CliConfigValueError");
        expect(message).toContain("db.ssl_enforcement.enabled");
      }
      expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
    });
  });

  it.effect(
    "fails on a malformed SUPABASE_DB_SSL_ENFORCEMENT_ENABLED override even when Postgres is already running",
    () => {
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[db.ssl_enforcement]\nenabled = true\n',
        running: true,
        projectEnvContents: "SUPABASE_DB_SSL_ENFORCEMENT_ENABLED=bogus\n",
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("CliConfigValueError");
          expect(message).toContain("db.ssl_enforcement.enabled");
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect(
    "ignores SUPABASE_DB_SSL_ENFORCEMENT_ENABLED when [db.ssl_enforcement] is absent from config.toml",
    () => {
      const { layer, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        projectEnvContents: "SUPABASE_DB_SSL_ENFORCEMENT_ENABLED=bogus\n",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        expect(createArgs(child.spawned)).not.toBeUndefined();
      });
    },
  );

  it.effect(
    "fails with a typed config error when [experimental.webhooks] is present without enabled = true, even when Postgres is already running",
    () => {
      // Experimental validation rejects any present [experimental.webhooks] section whose
      // enabled isn't explicitly true, unconditionally before the already-running check.
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[experimental.webhooks]\nenabled = false\n',
        running: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("DbConfigLoadError");
          expect(message).toContain(
            "Webhooks cannot be deactivated. [experimental.webhooks] enabled can either be true or left undefined",
          );
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect("starts normally when [experimental.webhooks] is absent from config.toml", () => {
    const { layer, child } = setup({ route: freshVolumeRoute(defaultRoute()) });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(createArgs(child.spawned)).not.toBeUndefined();
    });
  });

  it.effect(
    "never mentions api.auto_expose_new_tables on stderr, whatever the flag is set to",
    () => {
      // Each case's config.toml is written just before its own run — writing all three up
      // front would let the last write clobber the earlier ones in the shared temp workdir.
      const configContentsCases = [
        'project_id = "test"\n[api]\nauto_expose_new_tables = true\n',
        'project_id = "test"\n[api]\nauto_expose_new_tables = false\n',
        undefined,
      ];
      return Effect.gen(function* () {
        for (const configContents of configContentsCases) {
          const { layer, out } = setup({ configContents, route: freshVolumeRoute(defaultRoute()) });
          yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
          const onDiskConfig = yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            return yield* fs.readFileString(path.join(tempRoot.current, "supabase", "config.toml"));
          }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
          expect(onDiskConfig).toBe(configContents ?? 'project_id = "test"\n');
          expect(out.stderrText).not.toContain("auto_expose_new_tables");
        }
      });
    },
  );

  it.effect(
    "fails before creating any container when config.toml uses the removed [inbucket] section",
    () => {
      const { layer, child } = setup({
        configContents: 'project_id = "test"\n[inbucket]\n',
        route: freshVolumeRoute(defaultRoute()),
      });
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("DbConfigLoadError");
          expect(message).toContain(
            `inbucket in ${tempRoot.current}/supabase/config.toml is no longer supported. Use local_smtp instead.`,
          );
        }
        expect(child.spawned.some((s) => s.args[0] === "create")).toBe(false);
      });
    },
  );

  it.effect("fails on a malformed auth duration field even when the db is already running", () => {
    const { layer, out } = setup({
      configContents: 'project_id = "test"\n[auth.email]\nmax_frequency = "not-a-duration"\n',
      running: true,
    });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("DbConfigLoadError");
        expect(message).toContain("auth.email.max_frequency");
      }
      expect(out.stderrText).not.toContain("already running");
    });
  });

  it.effect("warns when auth.sms.enable_signup is true but no SMS provider is enabled", () => {
    const { layer, out } = setup({
      configContents: 'project_id = "test"\n[auth.sms]\nenable_signup = true\n',
      route: freshVolumeRoute(defaultRoute()),
    });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(out.stderrText).toContain("WARN: no SMS provider is enabled. Disabling phone login");
    });
  });

  it.effect("does not warn about SMS when auth is disabled", () => {
    const { layer, out } = setup({
      configContents:
        'project_id = "test"\n[auth]\nenabled = false\n[auth.sms]\nenable_signup = true\n',
      route: freshVolumeRoute(defaultRoute()),
    });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(out.stderrText).not.toContain("no SMS provider is enabled");
    });
  });

  it.effect(
    "does not add the Linux-only host.docker.internal extra host on a non-Linux platform",
    () => {
      const { layer, child } = setup({
        route: freshVolumeRoute(defaultRoute()),
        platform: "darwin",
      });
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
        const args = createArgs(child.spawned);
        expect(args?.includes("--add-host")).toBe(false);
      });
    },
  );

  it.effect("propagates a Docker inspect failure", () => {
    const { layer } = setup({ runningFails: true });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to inspect service");
      }
    });
  });

  it.effect("propagates a container-create failure and rolls back", () => {
    const base = defaultRoute();
    const route = freshVolumeRoute((args) => {
      if (args[0] === "create") return { exitCode: 1, stderr: ["boom"] };
      return base(args);
    });
    const { layer, child } = setup({ route });
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(rollbackWasAttempted(child.spawned)).toBe(true);
      expect(volumeRemovals(child.spawned)).toEqual([["volume", "rm", "-f", DB_CONTAINER]]);
    });
  });

  it.effect("emits a json result when the database is already running", () => {
    const { layer, out } = setup({ running: true, format: "json" });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.data?.["status"]).toBe("already-running");
    });
  });

  it.effect("emits a json result after starting the database", () => {
    const { layer, out, child } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(createArgs(child.spawned)).not.toBeUndefined();
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.data?.["status"]).toBe("started");
      // Progress text like "Starting database..." goes to stderr unconditionally, even in
      // json output mode — only structured payloads on stdout are format-gated.
      expect(out.stderrText).toContain("Starting database from backup...\n");
    });
  });
});

describe("db start stack backend", () => {
  const stackId = "b".repeat(64);
  const databaseCreation: Extract<ServiceCreation, { service: "database" }> = {
    service: "database",
    pin: selection.database,
    config: {
      databasePassword: Redacted.make("secret"),
      jwtSecret: Redacted.make("secret"),
      jwtExpiry: 3600,
    },
    endpoints: {},
  };

  const databaseInstance = (
    state: {
      running: boolean;
      destroyed: boolean;
      credentialsCalled?: boolean;
      pin: ArtifactPin;
      startedPin?: ArtifactPin;
    },
    onDestroy: () => void = () => {},
  ): DatabaseInstance => ({
    id: "database-primary",
    service: "database",
    start: Effect.sync(() => {
      state.running = true;
      state.startedPin = state.pin;
    }),
    ready: Effect.void,
    stop: Effect.sync(() => {
      state.running = false;
    }),
    restart: () => Effect.void,
    destroy: Effect.sync(() => {
      state.destroyed = true;
      onDestroy();
    }),
    prepare: Effect.void,
    status: Effect.sync(() => ({
      id: "database-primary",
      endpoints: state.running
        ? [{ name: "sql", protocol: "tcp" as const, host: "127.0.0.1", port: 54329 }]
        : [],
      config: { ...databaseCreation, pin: state.pin },
      lifecycle: state.running ? ("running" as const) : ("stopped" as const),
      health: state.running ? ("healthy" as const) : undefined,
      error: undefined,
      exit: undefined,
      currentOperation: undefined,
      wakeEnabled: state.running,
    })),
    followStatus: Stream.empty,
    readLogs: () => Stream.empty,
    credentials: () =>
      Effect.sync(() => {
        state.credentialsCalled = true;
        return { databaseUrl: "postgresql://postgres:secret@127.0.0.1:54329/postgres" };
      }),
    saveSnapshot: () => Effect.die("unused"),
    restoreSnapshot: () => Effect.die("unused"),
    resetData: Effect.die("unused"),
  });

  const stackFixture = (
    existing: boolean,
    running = false,
    standalone = false,
    pin: ArtifactPin = databaseCreation.pin,
  ) => {
    const state: {
      running: boolean;
      destroyed: boolean;
      credentialsCalled?: boolean;
      pin: ArtifactPin;
      startedPin?: ArtifactPin;
      reusedIds?: ReadonlyArray<string>;
    } = { running, destroyed: false, pin };
    let otherMemberIds: ReadonlyArray<string> = [];
    /** What the running owner binds; undefined while none runs. It is never saved. */
    let ownerAddress: ListenAddress | undefined;
    let ownerStops = 0;
    const launches: Array<{
      readonly operation: "create" | "open";
      readonly startOwner: boolean;
      readonly listenAddress: ListenAddress | undefined;
    }> = [];
    let members: ReadonlyArray<DatabaseInstance> = [];
    let registered: ReadonlyArray<DatabaseInstance> = [];
    const database = databaseInstance(state, () => {
      members = [];
      registered = [];
    });
    members = existing && !standalone ? [database] : [];
    registered = existing ? [database] : [];
    const stack: Stack = {
      id: stackId,
      services: {
        create: () => Effect.die("unused: composition factory creates database"),
        get: (id: string) =>
          id === database.id
            ? Effect.succeed(database)
            : otherMemberIds.includes(id)
              ? Effect.succeed({ ...database, id })
              : Effect.fail(new StackError({ operation: "get", message: `unknown ${id}` })),
        list: Effect.sync(() => registered),
      },
      listenAddress: { get: Effect.sync(() => ownerAddress ?? ("127.0.0.1" as const)) },
      apiTls: { get: Effect.undefined },
      credentials: {
        get: Effect.succeed({
          jwtSecret: "secret",
          postgresRootKey: "root-key",
          databasePassword: "secret",
          publishableKey: "sb_publishable_test",
          secretKey: "sb_secret_test",
          anonKey: "anon-token",
          serviceRoleKey: "service-token",
          jwks: '{"keys":[]}',
          gotrueJwtKeys: "[]",
          remoteJwks: "[]",
          anonKeyIsOverride: false,
          serviceRoleKeyIsOverride: false,
        }),
      },
      composition: {
        plan: (creations: ReadonlyArray<ServiceCreationInput>) =>
          Effect.sync(() =>
            creations.flatMap((creation) =>
              creation.service === "database" && registered.includes(database)
                ? [
                    creation.pin.image === state.pin.image
                      ? {
                          id: database.id,
                          service: "database" as const,
                          member: members.includes(database),
                          change: "unchanged" as const,
                        }
                      : {
                          id: database.id,
                          service: "database" as const,
                          member: members.includes(database),
                          change:
                            creation.pin.upstreamVersion === state.pin.upstreamVersion
                              ? ("changed" as const)
                              : ("incompatible" as const),
                          paths: ["pin"],
                          endpointsOnly: false,
                        },
                  ]
                : [],
            ),
          ),
        describe: Effect.sync(() => ({
          members: [...members.map(({ id }) => id), ...otherMemberIds].map((id) => ({
            id,
            activation: "eager" as const,
          })),
          dependencies: [],
        })),
        supabase: (
          creations: ReadonlyArray<ServiceCreationInput>,
          options?: { readonly reuseIds?: ReadonlyArray<string>; readonly retainMembers?: boolean },
        ) =>
          Effect.sync(() => {
            state.reusedIds = options?.reuseIds;
            const [creation] = creations;
            if (options?.reuseIds !== undefined && creation !== undefined) state.pin = creation.pin;
            members = creations.map(() => database);
            if (options?.retainMembers !== true) otherMemberIds = [];
            registered = [database];
            return members;
          }),
        configure: () => Effect.void,
        start: Effect.succeed([]),
        stop: Effect.succeed([]),
        restart: Effect.succeed([]),
      },
      startupEndpointChanges: Effect.succeed([]),
      stop: Effect.sync(() => {
        ownerStops += 1;
      }),
      destroy: Effect.void,
      gateway: unusedGateway,
      commands: { run: () => Effect.die("unused") },
    };
    return {
      stack,
      state,
      launches,
      /** How many times a command stopped the owner. */
      ownerStops: () => ownerStops,
      withOtherMembers: (ids: ReadonlyArray<string>) => {
        otherMemberIds = ids;
      },
      /** An owner a previous command launched, still up on `address`. */
      withRunningOwner: (address: ListenAddress) => {
        ownerAddress = address;
      },
      /** A create or open: it launches the owner on the requested address (loopback when none), or fails against a running one on another. */
      launch: (
        operation: "create" | "open",
        options: { readonly startOwner?: boolean; readonly listenAddress?: ListenAddress },
      ) => {
        launches.push({
          operation,
          startOwner: options.startOwner === true,
          listenAddress: options.listenAddress,
        });
        if (options.startOwner !== true) return Effect.void;
        if (ownerAddress === undefined) {
          ownerAddress = options.listenAddress ?? "127.0.0.1";
          return Effect.void;
        }
        return options.listenAddress !== undefined && options.listenAddress !== ownerAddress
          ? Effect.fail(
              new StackError({
                operation,
                message: `The stack is running and listening on ${ownerAddress}; stop it before starting it on ${options.listenAddress}`,
              }),
            )
          : Effect.void;
      },
    };
  };

  const stackLayer = (
    root: string,
    fixture: ReturnType<typeof stackFixture>,
    existing: boolean,
    createdNames: Array<string | undefined> = [],
    runtime: "native" | "docker" = "native",
    hostRunning = false,
  ) =>
    Layer.succeed(StackApi, {
      create: (options) => {
        createdNames.push(options.name);
        return fixture.launch("create", options).pipe(Effect.as(fixture.stack));
      },
      open: (options) => fixture.launch("open", options).pipe(Effect.as(fixture.stack)),
      discover: () => Effect.die("unused"),
      find: () =>
        Effect.succeed(
          existing
            ? Option.some({
                definition: {
                  id: stackId,
                  identity: { projectRoot: root, branchContext: "main", stackName: "default" },
                  runtime,
                  instances: [],
                  lifetime: "detached" as const,
                  composition: { members: [], dependencies: [] },
                },
                host: hostRunning
                  ? {
                      stackId,
                      identity: { projectRoot: root, branchContext: "main", stackName: "default" },
                      pid: 1,
                      port: 1,
                      release: "test",
                    }
                  : undefined,
              })
            : Option.none(),
        ),
      findDeleted: () => Effect.die("unused"),
    });

  it.effect("creates and starts only the primary database", () => {
    const { layer, catalogApplied } = setup({ recordCatalog: true });
    const fixture = stackFixture(false);
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, false),
          ),
        ),
      );
      expect(fixture.state.running).toBe(true);
      expect(catalogApplied).toEqual([{ serviceCount: 3 }]);
    });
  });

  it.effect("creates the stack --stack names when it does not exist yet", () => {
    const { layer } = setup({ stack: "feature" });
    const fixture = stackFixture(false);
    const createdNames: Array<string | undefined> = [];
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, false, createdNames),
          ),
        ),
      );
      expect(createdNames).toEqual(["feature"]);
      expect(fixture.state.running).toBe(true);
    });
  });

  describe("listen address", () => {
    const wideWarnings = (out: ReturnType<typeof setup>["out"]) =>
      out.messages.filter(
        ({ type, message }) => type === "warn" && message === WIDE_LISTEN_ADDRESS_WARNING,
      );
    const listenConfig = (address?: ListenAddress) =>
      `project_id = "test"\n${address === undefined ? "" : `[local]\nlisten_address = "${address}"\n`}`;
    const provided = (
      layer: ReturnType<typeof setup>["layer"],
      fixture: ReturnType<typeof stackFixture>,
      existing: boolean,
      runtime: "native" | "docker" = "native",
    ) =>
      Layer.mergeAll(
        layer,
        stackBackendLayer("stack"),
        stackLayer(tempRoot.current, fixture, existing, [], runtime),
      );

    it.effect("launches a new native stack's owner on the configured address and warns", () => {
      const { layer, out } = setup({ configContents: listenConfig("0.0.0.0") });
      const fixture = stackFixture(false);
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(provided(layer, fixture, false)));
        expect(fixture.launches).toEqual([
          { operation: "create", startOwner: true, listenAddress: "0.0.0.0" },
        ]);
        expect(yield* fixture.stack.listenAddress.get).toBe("0.0.0.0");
        expect(fixture.state.running).toBe(true);
        expect(wideWarnings(out)).toHaveLength(1);
      });
    });

    it.effect("asks for loopback on a native stack without the setting and stays quiet", () => {
      const { layer, out } = setup();
      const fixture = stackFixture(true);
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(provided(layer, fixture, true)));
        expect(fixture.launches).toEqual([
          { operation: "open", startOwner: true, listenAddress: "127.0.0.1" },
        ]);
        expect(yield* fixture.stack.listenAddress.get).toBe("127.0.0.1");
        expect(wideWarnings(out)).toEqual([]);
      });
    });

    it.effect("refuses to narrow a running owner and leaves its database stopped", () => {
      const { layer, out } = setup();
      const fixture = stackFixture(true);
      fixture.withRunningOwner("0.0.0.0");
      return Effect.gen(function* () {
        const error = yield* dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(provided(layer, fixture, true)),
          Effect.flip,
        );
        expect(error.message).toContain(
          "The stack is running and listening on 0.0.0.0; stop it before starting it on 127.0.0.1",
        );
        expect(fixture.state.running).toBe(false);
        expect(wideWarnings(out)).toEqual([]);
      });
    });

    it.effect("warns for a database already running under a wide owner", () => {
      const { layer, out } = setup({ configContents: listenConfig("0.0.0.0") });
      const fixture = stackFixture(true, true);
      fixture.withRunningOwner("0.0.0.0");
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(provided(layer, fixture, true)));
        expect(out.stderrText).toContain("already running");
        expect(wideWarnings(out)).toHaveLength(1);
      });
    });

    it.effect(
      "fails a Docker stack configured for loopback before it writes the lock or launches an owner",
      () => {
        const { layer, out } = setup({ configContents: listenConfig("127.0.0.1") });
        const fixture = stackFixture(true);
        const lock = `${tempRoot.current}/supabase/supabase.lock`;
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const error = yield* dbStart(DEFAULT_FLAGS).pipe(
            Effect.provide(provided(layer, fixture, true, "docker")),
            Effect.flip,
          );
          expect(error.message).toContain("127.0.0.1 only is not supported for Docker");
          expect(fixture.launches).toEqual([]);
          expect(yield* fs.exists(lock)).toBe(false);

          // The same start with a supported address writes the lock and launches the owner as is,
          // so the absence above is the check's doing. Containers always listen on every
          // interface, so there is nothing to warn about.
          const supported = setup({ configContents: listenConfig("0.0.0.0") });
          yield* dbStart(DEFAULT_FLAGS).pipe(
            Effect.provide(provided(supported.layer, fixture, true, "docker")),
          );
          expect(yield* fs.exists(lock)).toBe(true);
          expect(fixture.launches).toEqual([
            { operation: "open", startOwner: true, listenAddress: "0.0.0.0" },
          ]);
          expect(wideWarnings(out)).toEqual([]);
          expect(wideWarnings(supported.out)).toEqual([]);
        }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
      },
    );
  });

  it.effect("rejects --stack on the legacy backend before starting a container", () => {
    const { layer, child } = setup({ stack: "feature" });
    return Effect.gen(function* () {
      const error = yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
      expect(error.message).toBe("--stack requires the experimental stack backend.");
      expect(child.spawned).toEqual([]);
    });
  });

  it.effect("destroys a newly created database when catalog setup fails", () => {
    const { layer } = setup({ catalogFails: true });
    const fixture = stackFixture(false);
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, false),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fixture.state.destroyed).toBe(true);
      expect((yield* fixture.stack.composition.describe).members).toHaveLength(0);
    });
  });

  it.effect(
    "keeps a newly created database and the SB001 error when its end-state security check fails",
    () => {
      const { layer } = setup({
        configContents:
          'project_id = "test"\n[db.migrations.checks]\nrls_disabled_in_public = "error"\n',
        migrations: { "20261001000000_open.sql": "create table public.open_t(id int);\n" },
        findingRows: [
          {
            name: "rls_disabled_in_public",
            metadata: { schema: "public", name: "open_t", type: "table" },
          },
        ],
      });
      const fixture = stackFixture(false);
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              stackBackendLayer("stack"),
              stackLayer(tempRoot.current, fixture, false),
            ),
          ),
          Effect.exit,
        );

        const error = Exit.isFailure(exit)
          ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
          : undefined;
        expect(error).toBeInstanceOf(MigrationChecksBlockedError);
        expect(error instanceof MigrationChecksBlockedError && error.errorCode).toBe("SB001");
        expect(error instanceof MigrationChecksBlockedError && error.suggestion).toContain(
          "--skip-checks",
        );
        expect(fixture.state.running).toBe(true);
        expect(fixture.state.destroyed).toBe(false);
      });
    },
  );

  it.effect("destroys a newly created database when the security checks reject the config", () => {
    const { layer } = setup({
      configContents: 'project_id = "test"\n[api]\nschemas = ["public", "a,b"]\n',
      migrations: { "20261001000000_open.sql": "create table public.open_t(id int);\n" },
    });
    const fixture = stackFixture(false);
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, false),
          ),
        ),
        Effect.exit,
      );

      const error = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(error instanceof MigrationChecksBlockedError && error.reason).toBe("invalid_config");
      expect(fixture.state.destroyed).toBe(true);
    });
  });

  it.effect(
    "resumes the existing database when its pinned version matches the configured major",
    () => {
      const { layer, out, catalogApplied } = setup({ recordCatalog: true });
      const fixture = stackFixture(true);
      return Effect.gen(function* () {
        yield* dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              stackBackendLayer("stack"),
              stackLayer(tempRoot.current, fixture, true),
            ),
          ),
        );
        expect(fixture.state.running).toBe(true);
        expect(catalogApplied).toEqual([]);
        expect(out.stderrText).not.toContain("already running");
      });
    },
  );

  it.effect("rejects a different database major when resuming the saved stack", () => {
    const { layer, catalogApplied } = setup({ recordCatalog: true });
    const fixture = stackFixture(true, false, false, database15);
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, true),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fixture.state.running).toBe(false);
      expect(catalogApplied).toEqual([]);
    });
  });

  describe("a failed start", () => {
    const database15Fixture = () => stackFixture(true, false, false, database15);
    const failedStart = (hostRunning: boolean) => {
      const { layer } = setup({ recordCatalog: true });
      const fixture = database15Fixture();
      return {
        fixture,
        run: dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              stackBackendLayer("stack"),
              stackLayer(tempRoot.current, fixture, true, [], "native", hostRunning),
            ),
          ),
          Effect.exit,
        ),
      };
    };

    it.effect("stops the owner this command launched", () => {
      const { fixture, run } = failedStart(false);
      return Effect.gen(function* () {
        expect(Exit.isFailure(yield* run)).toBe(true);
        expect(fixture.ownerStops()).toBe(1);
      });
    });

    it.effect("leaves an owner it only attached to running", () => {
      const { fixture, run } = failedStart(true);
      return Effect.gen(function* () {
        expect(Exit.isFailure(yield* run)).toBe(true);
        expect(fixture.ownerStops()).toBe(0);
      });
    });

    it.effect("stops the owner of a stack it created when catalog setup fails", () => {
      const { layer } = setup({ catalogFails: true });
      const fixture = stackFixture(false);
      return Effect.gen(function* () {
        const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              stackBackendLayer("stack"),
              stackLayer(tempRoot.current, fixture, false),
            ),
          ),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(fixture.ownerStops()).toBe(1);
      });
    });
  });

  it.effect("starts a stopped database on the selected pin revision and keeps its instance", () => {
    const { layer } = setup({ recordCatalog: true });
    const savedPin = {
      ...selection.database,
      revision: selection.database.revision - 1,
      image: `${selection.database.image}-previous`,
    };
    const fixture = stackFixture(true, false, false, savedPin);
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, true),
          ),
        ),
      );
      expect(fixture.state.reusedIds).toEqual(["database-primary"]);
      expect(fixture.state.startedPin).toEqual(selection.database);
      expect(fixture.state.destroyed).toBe(false);
    });
  });

  it.effect("rebinds the database without detaching the other members of the saved stack", () => {
    const { layer } = setup({ recordCatalog: true });
    const savedPin = {
      ...selection.database,
      revision: selection.database.revision - 1,
      image: `${selection.database.image}-previous`,
    };
    const fixture = stackFixture(true, false, false, savedPin);
    fixture.withOtherMembers(["auth-primary", "rest-primary"]);
    return Effect.gen(function* () {
      yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, true),
          ),
        ),
      );
      expect(fixture.state.startedPin).toEqual(selection.database);
      expect((yield* fixture.stack.composition.describe).members.map(({ id }) => id)).toEqual([
        "database-primary",
        "auth-primary",
        "rest-primary",
      ]);
    });
  });

  it.effect("rejects a standalone database outside the saved composition", () => {
    const { layer, catalogApplied } = setup({ recordCatalog: true });
    const fixture = stackFixture(true, false, true);
    return Effect.gen(function* () {
      const exit = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, true),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("standalone database");
        expect(Cause.pretty(exit.cause)).toContain("Destroy");
      }
      expect(fixture.state.running).toBe(false);
      expect(fixture.state.destroyed).toBe(false);
      expect(catalogApplied).toEqual([]);
      expect(yield* fixture.stack.composition.describe).toMatchObject({ members: [] });
      expect((yield* fixture.stack.services.list).map(({ id }) => id)).toEqual([
        "database-primary",
      ]);
    });
  });

  it.effect("does not launch a stopped stack while resolving local credentials", () => {
    const { layer } = setup();
    const fixture = stackFixture(true, false);
    return Effect.gen(function* () {
      const exit = yield* stackLocalDatabaseConn.pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, true),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fixture.state.credentialsCalled).toBeUndefined();
    });
  });

  it.effect("uses the running primary's observed connection without launching its owner", () => {
    const { layer, out } = setup();
    const fixture = stackFixture(true, true);
    const provided = Layer.mergeAll(
      layer,
      stackBackendLayer("stack"),
      stackLayer(tempRoot.current, fixture, true),
    );
    return Effect.gen(function* () {
      const conn = yield* stackLocalDatabaseConn.pipe(Effect.provide(provided));
      expect(conn.host).toBe("127.0.0.1");
      expect(conn.port).toBe(54329);
      expect(conn.password).toBe("secret");
      expect(fixture.state.credentialsCalled).toBeUndefined();
      yield* dbStart(DEFAULT_FLAGS).pipe(Effect.provide(provided));
      expect(out.stderrText).toContain("already running");
      expect(fixture.state.destroyed).toBe(false);
    });
  });

  it.effect("points at running stacks when PostgreSQL runs out of shared memory segments", () => {
    const { layer } = setup();
    const fixture = stackFixture(false);
    const database: DatabaseInstance = {
      ...databaseInstance(fixture.state),
      start: Effect.fail(
        new StackError({
          operation: "start",
          message:
            "database-primary failed: PostgreSQL exited with code 1: FATAL:  could not create shared memory segment: No space left on device",
        }),
      ),
    };
    const stack: Stack = {
      ...fixture.stack,
      composition: { ...fixture.stack.composition, supabase: () => Effect.succeed([database]) },
    };
    return Effect.gen(function* () {
      const error = yield* dbStart(DEFAULT_FLAGS).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, { ...fixture, stack }, false),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({
        suggestion: expect.stringMatching(
          /`supabase stack list`.*`supabase stack stop --stack <id>`.*`supabase stack prune --dry-run`/,
        ),
      });
    });
  });

  it.effect("refuses --from-backup", () => {
    const { layer } = setup();
    const fixture = stackFixture(false);
    return Effect.gen(function* () {
      const exit = yield* dbStart(flags("backup.sql")).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            stackBackendLayer("stack"),
            stackLayer(tempRoot.current, fixture, false),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fixture.state.running).toBe(false);
    });
  });
});
