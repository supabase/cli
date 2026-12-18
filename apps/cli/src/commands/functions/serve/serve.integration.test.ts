import { generateKeyPairSync } from "node:crypto";
import { BunServices } from "@effect/platform-bun";
import { FileSystem, Path, PlatformError } from "effect";
import { FetchHttpClient } from "effect/http";

import { describe, expect, it } from "@effect/vitest";
import { CliConfigParseError } from "@supabase/config";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  PubSub,
  Queue,
  Ref,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { beforeEach, vi } from "vitest";

import {
  buildTestRuntime,
  mockCommandSettings,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withConfigEnv,
  withEnvVar,
} from "../../../../tests/helpers/command-mocks.ts";
import { toDockerPath } from "../../../shared/functions/functions-docker.ts";
import {
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
} from "../../../../tests/helpers/mocks.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import { functionsLocalConfigLoader } from "../../../command-internal/functions-local-config.ts";
import {
  SUGGEST_CONTAINER_MEMORY_LIMIT,
  SUGGEST_DOCKER_START_RERUN,
} from "../../../command-internal/docker-suggest.ts";
import { DebugFlag, NetworkIdFlag } from "../../../command-internal/global-flags.ts";
import { FileWatcher, type FileWatchEvent } from "../../../shared/runtime/file-watcher.service.ts";
import {
  ProcessControl,
  type CliProcessSignal,
} from "../../../shared/runtime/process-control.service.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { RemoteJwksKidCollisionError } from "../../../shared/auth/jwks.ts";
import { dockerfileServiceImage } from "../../../shared/services/dockerfile-images.ts";
import { slimImagesEnabled } from "../../../shared/services/slim-images.ts";
import { getRegistryImageUrl } from "../../../command-internal/docker-registry.ts";
import { noStackSelectorFlags } from "../../../command-internal/stack-target.ts";
import {
  CommandTelemetryAttributes,
  type CommandTelemetryAttributeValues,
} from "../../../telemetry/command-telemetry-attributes.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import {
  DockerLogsStreamError,
  EdgeRuntimeContainerCrashedError,
  EdgeRuntimeLogStreamLostError,
  ServeEnvError,
  ServeLocalDbInspectError,
  ServeLocalDbNotRunningError,
} from "../../../shared/functions/serve.errors.ts";
import {
  actionability,
  classifyCliErrorActionability,
  ErrorActionabilityId,
  unwrapNativeFailure,
} from "../../../shared/telemetry/error-actionability.ts";
import { normalizeCliError } from "../../../shared/output/normalize-error.ts";
import {
  serveFunctions,
  type FunctionsServeFlags,
  type FunctionsServeTimers,
} from "../../../shared/functions/serve.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";

interface DeployMockState {
  runCalls: Array<{
    command: string;
    args: ReadonlyArray<string>;
    options: unknown;
  }>;
  networkCalls: Array<{
    networkMode: string;
    projectId: string;
  }>;
  volumeCalls: Array<{
    volumeName: string;
    projectId: string;
  }>;
  runHandler:
    | undefined
    | ((
        command: string,
        args: ReadonlyArray<string>,
        options: unknown,
      ) =>
        | {
            exitCode: number;
            stdout: string;
            stderr: string;
          }
        // Fails the effect itself — models `spawnContainerCli` failing to spawn
        // any container runtime (neither docker nor podman on PATH), as opposed
        // to a spawned process exiting non-zero.
        | { failure: Error }
        | Effect.Effect<{ exitCode: number; stdout: string; stderr: string }>);
  reset(): void;
}

const deployMockState = vi.hoisted((): DeployMockState => ({
  runCalls: [],
  networkCalls: [],
  volumeCalls: [],
  runHandler: undefined,
  reset() {
    this.runCalls = [];
    this.networkCalls = [];
    this.volumeCalls = [];
    this.runHandler = undefined;
  },
}));

vi.mock("../../../shared/functions/functions-docker.ts", () =>
  Promise.all([
    vi.importActual<typeof import("../../../shared/functions/functions-docker.ts")>(
      "../../../shared/functions/functions-docker.ts",
    ),
    import("effect"),
    import("@effect/platform-bun"),
    import("../../../command-internal/docker-registry.ts"),
  ]).then(([actual, { Effect, FileSystem }, { BunServices }, { getRegistryImageUrl }]) => ({
    ...actual,
    ensureDockerNetwork: (networkMode: string, projectId: string) =>
      Effect.sync(() => {
        deployMockState.networkCalls.push({ networkMode, projectId });
      }),
    ensureDockerNamedVolume: (volumeName: string, projectId: string) =>
      Effect.sync(() => {
        deployMockState.volumeCalls.push({ volumeName, projectId });
      }),
    // Stubbed to the pure registry-mapping step, skipping the real
    // cache-check/pull (`docker image inspect`/`pull` via the real
    // `ChildProcessSpawner`, not this file's mocked `runChildProcess`),
    // which would otherwise insert real 4s/8s retry backoffs into every
    // test that reaches container start. See `functions-docker.unit.test.ts`
    // for that coverage.
    resolveFunctionsDockerImage: (
      image: string,
      projectEnvValues?: Readonly<Record<string, string>>,
    ) => getRegistryImageUrl(image, projectEnvValues),
    runChildProcess: (command: string, args: ReadonlyArray<string>, options?: unknown) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const envFile = args.flatMap((value, index) =>
          args[index - 1] === "--env-file" ? [value] : [],
        )[0];
        const enrichedOptions =
          envFile === undefined
            ? options
            : {
                ...(typeof options === "object" && options !== null ? options : {}),
                envFileContents: yield* fs.readFileString(envFile),
              };
        deployMockState.runCalls.push({ command, args: [...args], options: enrichedOptions });
        const result = deployMockState.runHandler?.(command, args, options) ?? {
          exitCode: 0,
          stdout: "",
          stderr: "",
        };
        if (Effect.isEffect(result)) return yield* result;
        if ("failure" in result) return yield* Effect.fail(result.failure);
        return result;
      }).pipe(Effect.provide(BunServices.layer)),
  })),
);

const tempRoot = useTempWorkdir("supabase-functions-serve-int-");

// Root bypasses POSIX permission bits, so chmod-based failure tests can't run there.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const { functionsServe } = await import("./serve.handler.ts");

interface LogProcessBehavior {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly pending?: boolean;
  readonly onSpawn?: () => Effect.Effect<void>;
}

function baseFlags(overrides: Partial<FunctionsServeFlags> = {}): FunctionsServeFlags {
  return {
    noVerifyJwt: Option.none(),
    envFile: Option.none(),
    importMap: Option.none(),
    inspect: false,
    inspectMode: Option.none(),
    inspectMain: false,
    all: true,
    ...overrides,
  };
}

function extractFlagValues(args: ReadonlyArray<string>, flag: string) {
  return args.flatMap((value, index) => (args[index - 1] === flag ? [value] : []));
}

const isStringRecord = Schema.is(Schema.Record(Schema.String, Schema.String));

const extractDockerEnvEntries = Effect.fnUntraced(function* (call: {
  args: ReadonlyArray<string>;
  options: unknown;
}) {
  const values = extractFlagValues(call.args, "-e");
  if (values.some((value) => value.includes("="))) {
    return values;
  }

  const envFile = extractFlagValues(call.args, "--env-file")[0];
  if (envFile !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const envFileContents =
      Predicate.hasProperty(call.options, "envFileContents") &&
      Predicate.isString(call.options.envFileContents)
        ? call.options.envFileContents
        : undefined;
    const contents = envFileContents ?? (yield* fs.readFileString(envFile));
    return contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  const env =
    Predicate.hasProperty(call.options, "env") && isStringRecord(call.options.env)
      ? call.options.env
      : undefined;
  if (env === undefined) {
    return values;
  }
  return values.map((name) => `${name}=${env[name] ?? ""}`);
}, Effect.provide(BunServices.layer));

function mockQueuedProcessControl() {
  const signals = Effect.runSync(Queue.unbounded<CliProcessSignal>());
  let exitCode: number | undefined;

  return {
    layer: Layer.succeed(
      ProcessControl,
      ProcessControl.of({
        awaitSignal: () => Queue.take(signals),
        awaitShutdown: Effect.never,
        holdSignals: () => Effect.void,
        exit: (code: number) =>
          Effect.gen(function* () {
            exitCode = code;
            return yield* Effect.never;
          }),
        setExitCode: (code: number) =>
          Effect.sync(() => {
            exitCode = code;
          }),
        getExitCode: Effect.sync(() => exitCode),
      }),
    ),
    signal(signal: CliProcessSignal = "SIGINT") {
      Queue.offerUnsafe(signals, signal);
    },
  };
}

function mockCommandTelemetry() {
  const records = Ref.makeUnsafe<ReadonlyArray<CommandTelemetryAttributeValues>>([]);

  return {
    provide: Effect.provideService(CommandTelemetryAttributes, {
      record: (values: CommandTelemetryAttributeValues) =>
        Ref.update(records, (current) => [...current, values]),
    }),
    recorded: Ref.get(records).pipe(
      Effect.map((recorded) => recorded.filter((values) => !("config_format" in values))),
    ),
  };
}

// `replay: false` delivers an event only to streams already subscribed, so a restart's
// re-subscription cannot see it again.
function mockFileWatcher(
  expectedPaths: ReadonlyArray<string> = [],
  { replay = true }: { readonly replay?: boolean } = {},
) {
  const pubsub = Effect.runSync(
    PubSub.unbounded<ReadonlyArray<FileWatchEvent>>({ replay: replay ? 8 : 0 }),
  );
  const expectedWatch = Deferred.makeUnsafe<void>();
  const expectedSubscription = Deferred.makeUnsafe<void>();
  const subscribedPaths = new Set<string>();
  const watchCalls: Array<{
    path: string;
    ignore?: ReadonlyArray<string>;
    recursive?: boolean;
  }> = [];

  return {
    layer: Layer.succeed(
      FileWatcher,
      FileWatcher.of({
        watch: (path, options) => {
          watchCalls.push({
            path,
            ignore: options?.ignore,
            recursive: options?.recursive,
          });
          if (
            expectedPaths.every((expectedPath) =>
              watchCalls.some((call) => call.path === expectedPath),
            )
          ) {
            Deferred.doneUnsafe(expectedWatch, Exit.void);
          }
          return Stream.unwrap(
            PubSub.subscribe(pubsub).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  subscribedPaths.add(path);
                  if (expectedPaths.every((expectedPath) => subscribedPaths.has(expectedPath))) {
                    Deferred.doneUnsafe(expectedSubscription, Exit.void);
                  }
                }),
              ),
              Effect.map(Stream.fromSubscription),
            ),
          );
        },
      }),
    ),
    emit(events: ReadonlyArray<FileWatchEvent>) {
      PubSub.publishUnsafe(pubsub, events);
    },
    get watchCalls() {
      return watchCalls;
    },
    awaitExpectedWatch: Deferred.await(expectedWatch),
    awaitExpectedSubscription: Deferred.await(expectedSubscription),
  };
}

function mockDockerLogSpawner(behaviors: ReadonlyArray<LogProcessBehavior>) {
  const spawned: Array<{ command: string; args: ReadonlyArray<string> }> = [];
  let index = 0;
  let liveHandles = 0;
  let maxLiveHandles = 0;

  return {
    layer: Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error(`unexpected child process kind: ${command._tag}`);
          }

          const record = {
            command: command.command,
            args: command.args.map(String),
          };
          spawned.push(record);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              liveHandles += 1;
              maxLiveHandles = Math.max(maxLiveHandles, liveHandles);
            }),
            () =>
              Effect.sync(() => {
                liveHandles -= 1;
              }),
          );
          const behavior = behaviors[Math.min(index, behaviors.length - 1)] ?? {};
          index += 1;
          if (behavior.onSpawn !== undefined) yield* behavior.onSpawn();

          const exitCode =
            behavior.pending === true
              ? Effect.never
              : Effect.succeed(ChildProcessSpawner.ExitCode(behavior.exitCode ?? 0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1_000 + spawned.length),
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
            isRunning: Effect.succeed(behavior.pending === true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout:
              behavior.stdout === undefined
                ? Stream.empty
                : Stream.make(new TextEncoder().encode(behavior.stdout)),
            stderr:
              behavior.stderr === undefined
                ? Stream.empty
                : Stream.make(new TextEncoder().encode(behavior.stderr)),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    get spawned() {
      return spawned;
    },
    get maxLiveHandles() {
      return maxLiveHandles;
    },
  };
}

interface SetupOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly debug?: boolean;
  readonly workdir?: string;
  readonly networkId?: Option.Option<string>;
  readonly projectId?: Option.Option<string>;
  readonly processControl?:
    | ReturnType<typeof mockProcessControl>
    | ReturnType<typeof mockQueuedProcessControl>;
  readonly fileWatcher?: ReturnType<typeof mockFileWatcher>;
  readonly childSpawner?: ReturnType<typeof mockDockerLogSpawner>;
}

function setupServe(options: SetupOptions = {}) {
  const workdir = options.workdir ?? tempRoot.current;
  const out = mockOutput({ format: "text", interactive: false });
  const telemetry = mockTelemetryStateTracked();
  const cliSettings = mockCommandSettings({
    workdir,
    projectId: options.projectId ?? Option.none(),
  });
  const api = mockCommandPlatformApiService({ v1: {} });
  const processControl = options.processControl ?? mockProcessControl();
  const fileWatcher = options.fileWatcher ?? mockFileWatcher();
  const childSpawner = options.childSpawner ?? mockDockerLogSpawner([{ exitCode: 1 }]);

  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    noStackSelectorFlags,
    buildTestRuntime({
      out,
      api: {
        ...api,
        ...(options.fetch === undefined
          ? {}
          : {
              httpClientLayer: FetchHttpClient.layer.pipe(
                Layer.provide(Layer.succeed(FetchHttpClient.Fetch, options.fetch)),
              ),
            }),
      },
      cliSettings,
      telemetry: telemetry.layer,
      runtimeInfo: mockRuntimeInfo({
        cwd: workdir,
        homeDir: workdir,
        platform: "linux",
      }),
      processControl,
    }),
    fileWatcher.layer,
    childSpawner.layer,
    Layer.succeed(DebugFlag, options.debug ?? false),
    Layer.succeed(NetworkIdFlag, options.networkId ?? Option.none()),
    Layer.mock(StackApi, {}),
  );

  return { layer, out, telemetry, processControl, fileWatcher, childSpawner };
}

/**
 * Mirrors `serve.handler.ts`'s wiring but calls `serveFunctions` directly so a test can override
 * its shutdown-grace/log-retry timers, which the handler's own signature doesn't expose.
 */
function serveWithTimers(flags: FunctionsServeFlags, timers: FunctionsServeTimers) {
  return Effect.gen(function* () {
    const cliSettings = yield* CommandSettings;
    const runtimeInfo = yield* RuntimeInfo;
    const telemetryState = yield* TelemetryState;
    const debug = yield* DebugFlag;
    const networkId = yield* NetworkIdFlag;
    const path = yield* Path.Path;

    yield* serveFunctions(flags, {
      projectRoot: cliSettings.workdir,
      supabaseDir: path.join(cliSettings.workdir, "supabase"),
      flagCwd: runtimeInfo.cwd,
      platform: runtimeInfo.platform,
      debug,
      networkId,
      projectIdOverride: cliSettings.projectId,
      localConfigLoader: functionsLocalConfigLoader,
      timers,
    }).pipe(Effect.ensuring(telemetryState.flush));
  });
}

// Opens when serve starts a sleep of `period`, so a test acts inside that window instead of
// racing it.
function sleepProbe(period: Duration.Duration, window: string) {
  const opened = Deferred.makeUnsafe<void>();

  return {
    period,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Clock.clockWith((clock) =>
        Effect.provideService(effect, Clock.Clock, {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) =>
            Duration.equals(duration, period)
              ? Deferred.succeed(opened, undefined).pipe(Effect.andThen(clock.sleep(duration)))
              : clock.sleep(duration),
        }),
      ),
    awaitOpened: Effect.fnUntraced(function* (serving: Fiber.Fiber<unknown, unknown>) {
      const didOpen = yield* Effect.raceFirst(
        Deferred.await(opened).pipe(Effect.as(true)),
        Fiber.await(serving).pipe(Effect.as(false)),
      );
      expect(didOpen, `serve ended before the ${window} opened`).toBe(true);
    }),
  };
}

function shutdownGraceProbe() {
  return sleepProbe(Duration.millis(2_345), "shutdown grace window");
}

const writeCliConfig = Effect.fnUntraced(function* (content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
  yield* fs.writeFileString(path.join(tempRoot.current, "supabase", "config.toml"), content);
}, Effect.provide(BunServices.layer));

const writeFunctionFile = Effect.fnUntraced(function* (
  slug: string,
  relativePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pathname = path.join(tempRoot.current, "supabase", "functions", slug, relativePath);
  yield* fs.makeDirectory(path.dirname(pathname), { recursive: true });
  yield* fs.writeFileString(pathname, contents);
}, Effect.provide(BunServices.layer));

const writeProjectFile = Effect.fnUntraced(function* (relativePath: string, contents: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pathname = path.join(tempRoot.current, relativePath);
  yield* fs.makeDirectory(path.dirname(pathname), { recursive: true });
  yield* fs.writeFileString(pathname, contents);
}, Effect.provide(BunServices.layer));

const decodeFunctionsContainerConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        verifyJWT: Schema.Boolean,
        entrypointPath: Schema.String,
        importMapPath: Schema.optionalKey(Schema.String),
        staticFiles: Schema.optionalKey(Schema.Array(Schema.String)),
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  ),
);

const decodeJwks = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      keys: Schema.Array(
        Schema.Struct({ kty: Schema.String, kid: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
);

beforeEach(() => {
  deployMockState.reset();
});

describe("functions serve integration", () => {
  it.live("overlays each Function's env file on the shared fallback", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("world", "index.ts", 'Deno.serve(() => new Response("world"))\n');
      yield* writeProjectFile(
        path.join("supabase", "functions", ".env"),
        ["SHARED=shared", "GLOBAL_ONLY=global", ""].join("\n"),
      );
      yield* writeFunctionFile(
        "hello",
        ".env",
        ["SHARED=hello", "FUNCTION_ONLY=hello", "SUPABASE_SKIP=ignored", ""].join("\n"),
      );
      yield* writeFunctionFile(
        "world",
        ".env",
        ["SHARED=world", "FUNCTION_ONLY=world", ""].join("\n"),
      );

      const { layer, out } = setupServe({ childSpawner });
      yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const envs = yield* extractDockerEnvEntries(dockerRun);
      expect(envs).toContain("SHARED=shared");
      expect(envs).toContain("GLOBAL_ONLY=global");
      const functionsConfig = envs.find((entry) =>
        entry.startsWith("SUPABASE_INTERNAL_FUNCTIONS_CONFIG="),
      );
      expect(functionsConfig).toBeDefined();
      if (functionsConfig === undefined) {
        throw new Error("missing functions config env");
      }

      expect(
        yield* decodeFunctionsContainerConfig(
          functionsConfig.slice("SUPABASE_INTERNAL_FUNCTIONS_CONFIG=".length),
        ),
      ).toEqual({
        hello: expect.objectContaining({
          env: { SHARED: "hello", FUNCTION_ONLY: "hello" },
        }),
        world: expect.objectContaining({
          env: { SHARED: "world", FUNCTION_ONLY: "world" },
        }),
      });
      expect(out.stderrText).toContain(
        "Env name cannot start with SUPABASE_, skipping: SUPABASE_SKIP\n",
      );
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("uses an explicit env file instead of automatic Function env files", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeProjectFile(
        path.join("supabase", "functions", ".env"),
        ["SOURCE=shared", "GLOBAL_ONLY=global", ""].join("\n"),
      );
      yield* writeFunctionFile("hello", ".env", "INVALID-KEY=must-not-be-read\n");
      yield* writeProjectFile(
        "custom.env",
        ["SOURCE=explicit", "EXPLICIT_ONLY=explicit", ""].join("\n"),
      );

      const { layer } = setupServe({ childSpawner });
      yield* functionsServe(baseFlags({ envFile: Option.some("custom.env") })).pipe(
        Effect.provide(layer),
        Effect.flip,
      );

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const envs = yield* extractDockerEnvEntries(dockerRun);
      expect(envs).toContain("SOURCE=explicit");
      expect(envs).toContain("EXPLICIT_ONLY=explicit");
      expect(envs).not.toContain("GLOBAL_ONLY=global");
      const functionsConfig = envs.find((entry) =>
        entry.startsWith("SUPABASE_INTERNAL_FUNCTIONS_CONFIG="),
      );
      expect(functionsConfig).toBeDefined();
      if (functionsConfig === undefined) {
        throw new Error("missing functions config env");
      }
      expect(
        yield* decodeFunctionsContainerConfig(
          functionsConfig.slice("SUPABASE_INTERNAL_FUNCTIONS_CONFIG=".length),
        ),
      ).toEqual({
        hello: {
          verifyJWT: true,
          entrypointPath: "supabase/functions/hello/index.ts",
        },
      });
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live.each([
    ["per-function", "supabase/functions/hello/.env"],
    ["default", "supabase/functions/.env"],
  ] as const)(
    "rejects a BOM-prefixed %s env file without starting the runtime",
    ([, relativePath]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const supabaseDir = path.join(tempRoot.current, "supabase");
        const functionDir = path.join(supabaseDir, "functions", "hello");
        yield* fs.makeDirectory(functionDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(supabaseDir, "config.toml"),
          'project_id = "test-project"\n',
        );
        yield* fs.writeFileString(
          path.join(functionDir, "index.ts"),
          'Deno.serve(() => new Response("hello"))\n',
        );
        const envPath = path.join(tempRoot.current, relativePath);
        yield* fs.writeFileString(envPath, "\uFEFFFOO=secret-value\n");

        const { layer } = setupServe();
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);
        expect(error.message).toContain(`failed to parse environment file: ${envPath}`);
        expect(error.message).toContain("unexpected character");
        expect(error.message).not.toContain("secret-value");
        expect(deployMockState.runCalls.some((call) => call.args[0] === "create")).toBe(false);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("fails before starting the runtime when a Function env file is malformed", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      const functionEnvPath = path.join(tempRoot.current, "supabase", "functions", "hello", ".env");
      yield* writeFunctionFile("hello", ".env", "API-KEY=secret-value\n");

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(unwrapNativeFailure(error)).toBeInstanceOf(ServeEnvError);
      expect(error.message).toContain(`failed to parse environment file: ${functionEnvPath}`);
      expect(error.message).toContain("unexpected character '-' in variable name");
      expect(error.message).not.toContain("secret-value");
      expect(error.message).not.toContain('near "API-KEY=secret-value"');
      expect(normalizeCliError(error).code).toBe("ServeEnvError");
      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(0);
      expect(deployMockState.networkCalls).toHaveLength(0);
      expect(deployMockState.volumeCalls).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("fails with a read env-file error when the --env-file path is a directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeProjectFile(path.join("envdir", "keep"), "");

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags({ envFile: Option.some("envdir") })).pipe(
        Effect.provide(layer),
        Effect.flip,
      );

      expect(error.message).toContain("failed to load environment file:");
      expect(normalizeCliError(error).code).toBe("ServeEnvError");
      expect(classifyCliErrorActionability(error).error_fingerprint).toBe(
        "tag:ServeEnvError:filesystem_io",
      );
      expect(deployMockState.runCalls.some((call) => call.args[0] === "create")).toBe(false);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live.each([
    [
      "create",
      "Bind for 0.0.0.0:54321 failed: port is already allocated",
      "port_in_use",
      "tag:EdgeRuntimeDockerStepError:port_conflict",
      undefined,
    ],
    [
      "create",
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      "daemon_down",
      "tag:EdgeRuntimeDockerStepError:docker_not_running",
      SUGGEST_DOCKER_START_RERUN,
    ],
    [
      "cp",
      "unexpected copy failure",
      "other",
      "tag:EdgeRuntimeDockerStepError:engine_command_copy",
      undefined,
    ],
    [
      "start",
      "unexpected start failure",
      "other",
      "tag:EdgeRuntimeDockerStepError:engine_command_start",
      undefined,
    ],
  ] as const)(
    "fails a %s step with a typed Docker step error read from stderr",
    ([step, stderr, reason, fingerprint, suggestion]) => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === step) {
          return { exitCode: 1, stdout: "", stderr };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      return Effect.gen(function* () {
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

        const { layer } = setupServe();
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(unwrapNativeFailure(error)).toMatchObject({
          _tag: "EdgeRuntimeDockerStepError",
          step,
          reason,
        });
        expect(error.message).toContain(stderr);
        expect(classifyCliErrorActionability(error).error_fingerprint).toBe(fingerprint);
        expect(normalizeCliError(error).suggestion).toBe(suggestion);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live(
    "skips a disabled function and sets up the runtime before a malformed functions/.env fails",
    () => {
      return Effect.gen(function* () {
        yield* writeCliConfig(
          ['project_id = "test-project"', "[functions.off]", "enabled = false", ""].join("\n"),
        );
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeProjectFile("supabase/functions/.env", "API-KEY=secret-value\n");

        const { layer, out } = setupServe();
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error.message).toContain("failed to parse environment file:");
        expect(out.stderrText).toContain("Skipped serving Function: off\n");
        expect(deployMockState.volumeCalls).toHaveLength(1);
        expect(deployMockState.networkCalls).toHaveLength(1);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("reports a missing entrypoint before a missing explicit env file", () => {
    return Effect.gen(function* () {
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/missing.ts"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags({ envFile: Option.some("missing.env") })).pipe(
        Effect.provide(layer),
        Effect.flip,
      );

      expect(error.message).toContain("failed to read file:");
      expect(error.message).not.toContain("missing.env");
      expect(deployMockState.volumeCalls).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live(
    "reports a malformed function env file before a later function's missing entrypoint",
    () => {
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "[functions.a]",
            "[functions.b]",
            'entrypoint = "./functions/b/missing.ts"',
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile("a", "index.ts", 'Deno.serve(() => new Response("a"))\n');
        yield* writeFunctionFile("a", ".env", "API-KEY=secret-value\n");
        yield* writeFunctionFile("b", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe();
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error.message).toContain(
          `failed to parse environment file: ${path.join(tempRoot.current, "supabase", "functions", "a", ".env")}`,
        );
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live(
    "starts the runtime from config-defined functions and wires env, binds, and telemetry",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([
        {
          exitCode: 1,
          stderr: "error running container: exit 1",
        },
      ]);

      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "[functions.hello]",
            'entrypoint = "./functions/hello/src/main.ts"',
            'import_map = "./functions/hello/deno.json"',
            'static_files = ["./shared/index.html"]',
            "",
            "[functions.disabled]",
            "enabled = false",
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile(
          "hello",
          "src/main.ts",
          'Deno.serve(() => new Response("hello"))\n',
        );
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');
        yield* writeProjectFile("supabase/shared/index.html", "<h1>hello</h1>\n");
        yield* writeProjectFile(
          path.join("supabase", "functions", ".env"),
          ["HELLO=WORLD", "SUPABASE_SKIP=1", ""].join("\n"),
        );
        yield* writeProjectFile(
          path.join("supabase", ".temp", "edge-runtime-version"),
          "1.73.13\n",
        );

        const { layer, out, telemetry } = setupServe({ childSpawner });

        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("error running container: exit 1");
        }

        expect(deployMockState.volumeCalls).toEqual([
          {
            volumeName: "supabase_edge_runtime_test-project",
            projectId: "test-project",
          },
        ]);
        expect(deployMockState.networkCalls).toEqual([
          {
            networkMode: "supabase_network_test-project",
            projectId: "test-project",
          },
        ]);
        expect(telemetry.flushed).toBe(true);
        expect(out.stderrText).toContain("Setting up Edge Functions runtime...\n");
        expect(out.stderrText).toContain("Skipped serving Function: disabled\n");

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        expect(dockerRun.args).toContain("--network");
        expect(dockerRun.args).toContain("supabase_network_test-project");
        expect(dockerRun.args).toContain("--add-host");
        expect(dockerRun.args).toContain("host.docker.internal:host-gateway");
        // The pin's content is applied verbatim as the tag: a bare pin
        // stays bare, no `v` synthesized.
        expect(dockerRun.args).toContain("public.ecr.aws/supabase/edge-runtime:1.73.13");
        // The main service is `docker cp`-streamed in, never a single-file host bind.
        expect(
          extractFlagValues(dockerRun.args, "-v").some((value) =>
            value.includes(":/root/index.ts"),
          ),
        ).toBe(false);
        const bringUpSteps = deployMockState.runCalls
          .map((call) => call.args[0])
          .filter((step) => step === "create" || step === "cp" || step === "start");
        expect(bringUpSteps).toEqual(["create", "cp", "start"]);
        expect(deployMockState.runCalls.map((call) => call.args.slice(0, 3))).toContainEqual([
          "cp",
          "-",
          "supabase_edge_runtime_test-project:/",
        ]);
        expect(extractFlagValues(dockerRun.args, "--workdir")).toEqual([
          toDockerPath(tempRoot.current, path),
        ]);
        expect(dockerRun.args[dockerRun.args.length - 1]).toBe(
          "exec edge-runtime start --main-service=/root --port=8081 --policy=per_worker\n",
        );

        const envs = yield* extractDockerEnvEntries(dockerRun);
        expect(envs).toContain("HELLO=WORLD");
        expect(envs).not.toContain("SUPABASE_SKIP=1");
        const functionsConfig = envs.find((entry) =>
          entry.startsWith("SUPABASE_INTERNAL_FUNCTIONS_CONFIG="),
        );
        expect(functionsConfig).toBeDefined();
        if (functionsConfig === undefined) {
          throw new Error("missing functions config env");
        }

        expect(
          yield* decodeFunctionsContainerConfig(
            functionsConfig.slice("SUPABASE_INTERNAL_FUNCTIONS_CONFIG=".length),
          ),
        ).toEqual({
          hello: {
            verifyJWT: true,
            entrypointPath: "supabase/functions/hello/src/main.ts",
            importMapPath: "supabase/functions/hello/deno.json",
            staticFiles: ["supabase/shared/index.html"],
          },
        });

        // The reload must carry bring-up's `--nginx-conf`; a bare `kong reload`
        // re-renders nginx.conf from Kong's default template and drops the
        // `email_templates` server GoTrue fetches.
        expect(deployMockState.runCalls).toContainEqual({
          command: "docker",
          args: [
            "exec",
            "supabase_kong_test-project",
            "kong",
            "reload",
            "--nginx-conf",
            "/home/kong/custom_nginx.template",
          ],
          options: { stdout: "ignore", stderr: "pipe" },
        });

        expect(childSpawner.spawned).toEqual([
          {
            command: "docker",
            args: ["logs", "-f", "--timestamps", "supabase_edge_runtime_test-project"],
          },
          {
            command: "docker",
            args: [
              "container",
              "inspect",
              "supabase_edge_runtime_test-project",
              "--format",
              "{{json .State}}",
            ],
          },
        ]);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("copies multiline env values into the container without a bind or argv", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([
      { exitCode: 1, stderr: "error running container: exit 1" },
    ]);

    const multilineValue = ["-----BEGIN KEY-----", "EOF_ENV_0", "line-3", "-----END KEY-----"].join(
      "\n",
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeProjectFile(
        path.join("supabase", "functions", ".env"),
        [`MULTILINE_SECRET="${multilineValue}"`, ""].join("\n"),
      );

      const { layer } = setupServe({ childSpawner });

      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);
      expect(error).toBeInstanceOf(Error);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      expect(dockerRun.args).toContain(
        yield* getRegistryImageUrl(dockerfileServiceImage("edgeruntime", yield* slimImagesEnabled)),
      );
      expect(dockerRun.args.join(" ")).not.toContain(multilineValue);
      expect(dockerRun.args.join(" ")).not.toContain("EOF_ENV_0");

      expect(
        extractFlagValues(dockerRun.args, "-v").some((bind) =>
          bind.includes("/root/.supabase/multiline-env"),
        ),
      ).toBe(false);

      const cp = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "cp",
      );
      const stdin =
        cp !== undefined && Predicate.hasProperty(cp.options, "stdin")
          ? cp.options.stdin
          : undefined;
      const isCpArchiveStream = (value: unknown): value is Stream.Stream<Uint8Array> =>
        Stream.isStream(value);
      if (!isCpArchiveStream(stdin)) return yield* Effect.die("docker cp stdin was not a stream");
      const archiveBytes = (yield* Stream.runCollect(stdin))[0];
      if (!(archiveBytes instanceof Uint8Array)) {
        return yield* Effect.die("docker cp stdin did not contain archive bytes");
      }
      const files = yield* Effect.promise(() => new Bun.Archive(archiveBytes).files());
      const readEntry = (name: string) => {
        const file = files.get(name);
        return file === undefined ? Effect.void : Effect.promise(() => file.text());
      };
      const script = yield* readEntry("root/.supabase/multiline-env/multiline-env.sh");
      expect(script).toContain(
        'MULTILINE_SECRET="$(cat /root/.supabase/multiline-env/values/env-0; printf x)"',
      );
      expect(script).toContain('export MULTILINE_SECRET="${MULTILINE_SECRET%x}"');
      expect(script).not.toContain(multilineValue);
      expect(script).not.toContain("EOF_ENV_0");
      expect(yield* readEntry("root/.supabase/multiline-env/values/env-0")).toBe(multilineValue);
      expect(files.has("root/index.ts")).toBe(true);
      expect(dockerRun.args.at(-1)).toContain(". /root/.supabase/multiline-env/multiline-env.sh\n");
      expect(
        yield* fs.exists(
          path.join(
            tempRoot.current,
            "supabase",
            ".temp",
            "start-secrets",
            "supabase_edge_runtime_test-project",
          ),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live(
    "cleans up a stale multiline-env directory from a previous run even when this run has no multiline secrets",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staleMultilineEnvDir = path.join(
          tempRoot.current,
          "supabase",
          ".temp",
          "start-secrets",
          "supabase_edge_runtime_test-project",
          "multiline-env",
        );
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeProjectFile(
          path.join("supabase", "functions", ".env"),
          ["HELLO=WORLD", ""].join("\n"),
        );
        // Simulates a stale directory left behind by an earlier run that had multiline secrets.
        yield* fs.makeDirectory(path.join(staleMultilineEnvDir, "values"), {
          recursive: true,
          mode: 0o700,
        });
        yield* fs.writeFileString(
          path.join(staleMultilineEnvDir, "multiline-env.sh"),
          "stale script\n",
        );
        yield* fs.writeFileString(
          path.join(staleMultilineEnvDir, "values", "env-0"),
          "stale secret\n",
        );

        let staleDirExistedAfterBringUp: boolean | undefined;
        const childSpawner = mockDockerLogSpawner([
          {
            exitCode: 1,
            stderr: "error running container: exit 1",
            onSpawn: () =>
              fs.exists(staleMultilineEnvDir).pipe(
                Effect.map((exists) => {
                  staleDirExistedAfterBringUp = exists;
                }),
                Effect.orDie,
              ),
          },
        ]);
        const { layer } = setupServe({ childSpawner });

        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);
        expect(error).toBeInstanceOf(Error);

        expect(staleDirExistedAfterBringUp).toBe(false);
        expect(yield* fs.exists(staleMultilineEnvDir)).toBe(false);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("fails before startup when a multiline env name is not a shell identifier", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeProjectFile(
        path.join("supabase", "functions", ".env"),
        ['FOO.BAR="line-1\nline-2"', ""].join("\n"),
      );

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("invalid multiline environment variable name");
        expect(error.message).toContain("FOO.BAR");
      }
      expect(normalizeCliError(error).code).toBe("ServeEnvError");
      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("sanitizes dotenv parse failures from config env files", () => {
    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeProjectFile(".env.development", "API-KEY=secret-value\n");
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toBe("failed to parse environment file: .env.development");
      }
      expect(deployMockState.runCalls).toHaveLength(0);
    }).pipe((body) => withEnvVar("SUPABASE_ENV", "development", body));
  });

  it.live("skips missing unused import map targets during serve startup", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([
      {
        exitCode: 1,
        stderr: "error running container: exit 1",
      },
    ]);

    return Effect.gen(function* () {
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/index.ts"',
          'import_map = "./functions/hello/deno.json"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile(
        "hello",
        "deno.json",
        '{"imports":{"unused-alias/":"../missing-shared/"}}',
      );

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("error running container: exit 1");
      }
      expect(
        deployMockState.runCalls.some(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toBe(true);
    });
  });

  it.live("binds deno.json import map references outside the project root", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([
      {
        exitCode: 1,
        stderr: "external import map logs failed",
      },
    ]);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const externalImportMapPath = path.join(
        path.dirname(tempRoot.current),
        "shared-import-map.json",
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/index.ts"',
          'import_map = "./functions/hello/deno.json"',
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(externalImportMapPath, '{"imports":{}}');
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile(
        "hello",
        "deno.json",
        '{"importMap":"../../../../shared-import-map.json"}',
      );

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("external import map logs failed");
      }

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create invocation");
      }
      // `buildDockerBinds` realpath-resolves host paths, so compare against the
      // resolved path (on macOS the temp dir lives under /var -> /private/var).
      const resolvedExternalImportMapPath = yield* fs.realPath(externalImportMapPath);
      expect(
        extractFlagValues(dockerRun.args, "-v").some(
          (value) =>
            value.startsWith(`${resolvedExternalImportMapPath}:`) &&
            value.endsWith("/shared-import-map.json:ro"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("binds git-root workspace imports for serve", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([
      {
        exitCode: 1,
        stderr: "workspace import logs failed",
      },
    ]);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedPath = path.join(tempRoot.current, "packages", "shared", "src", "index.ts");

      yield* fs.makeDirectory(path.join(tempRoot.current, ".git"), { recursive: true });
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/index.ts"',
          'import_map = "./functions/hello/deno.json"',
          "",
        ].join("\n"),
      );
      yield* writeProjectFile("packages/shared/src/index.ts", 'export const shared = "hello"\n');
      yield* writeFunctionFile(
        "hello",
        "index.ts",
        [
          'import { shared } from "@repo/shared"',
          "Deno.serve(() => new Response(shared))",
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile(
        "hello",
        "deno.json",
        '{"imports":{"@repo/shared":"../../../packages/shared/src/index.ts"}}',
      );

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("workspace import logs failed");
      }

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create invocation");
      }
      const resolvedSharedPath = yield* fs.realPath(sharedPath);
      expect(
        extractFlagValues(dockerRun.args, "-v").some(
          (value) =>
            value.startsWith(`${resolvedSharedPath}:`) &&
            value.endsWith("/packages/shared/src/index.ts:ro"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live(
    "mounts a workspace package once when functions import the directory and its files",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([
        {
          exitCode: 1,
          stderr: "overlapping bind logs failed",
        },
      ]);

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tempRoot.current, ".git"), { recursive: true });
        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "[functions.hello]",
            'entrypoint = "./functions/hello/index.ts"',
            'import_map = "./functions/hello/deno.json"',
            "",
          ].join("\n"),
        );
        yield* writeProjectFile("packages/orm/index.ts", 'export * from "./core/foo.ts";\n');
        yield* writeProjectFile("packages/orm/core/foo.ts", 'export const foo = "foo";\n');
        yield* writeFunctionFile(
          "hello",
          "index.ts",
          [
            'import { foo } from "@proj/orm/core/foo.ts";',
            'import "@proj/orm/index.ts";',
            "Deno.serve(() => new Response(foo))",
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile(
          "hello",
          "deno.json",
          '{"imports":{"@proj/orm/":"../../../packages/orm/"}}',
        );

        const { layer } = setupServe({ childSpawner });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("overlapping bind logs failed");
        }

        const dockerCreate = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerCreate).toBeDefined();
        if (dockerCreate === undefined) {
          throw new Error("expected docker create invocation");
        }
        const bindValues = extractFlagValues(dockerCreate.args, "-v");
        const resolvedOrmDir = yield* fs.realPath(path.join(tempRoot.current, "packages", "orm"));
        expect(bindValues.some((value) => value.startsWith(`${resolvedOrmDir}:`))).toBe(true);
        expect(bindValues.filter((value) => value.startsWith(`${resolvedOrmDir}/`))).toEqual([]);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("keeps --workdir when an import-map ancestor mount absorbs every project bind", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([
      {
        exitCode: 1,
        stderr: "ancestor mount logs failed",
      },
    ]);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realRoot = yield* fs.realPath(tempRoot.current);
      const projectDir = path.join(realRoot, "apps", "api");
      const functionDir = path.join(projectDir, "supabase", "functions", "hello");
      yield* fs.makeDirectory(path.join(realRoot, ".git"), { recursive: true });
      yield* fs.makeDirectory(functionDir, { recursive: true });
      yield* fs.makeDirectory(path.join(realRoot, "apps", "shared"), { recursive: true });
      yield* fs.writeFileString(
        path.join(projectDir, "supabase", "config.toml"),
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/index.ts"',
          'import_map = "./functions/hello/deno.json"',
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(realRoot, "apps", "shared", "index.ts"),
        'export const s = "s";\n',
      );
      yield* fs.writeFileString(
        path.join(functionDir, "index.ts"),
        ['import { s } from "~/shared/index.ts";', "Deno.serve(() => new Response(s))", ""].join(
          "\n",
        ),
      );
      yield* fs.writeFileString(
        path.join(functionDir, "deno.json"),
        '{"imports":{"~/":"../../../../"}}',
      );

      const { layer } = setupServe({ workdir: projectDir, childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("ancestor mount logs failed");
      }

      const dockerCreate = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerCreate).toBeDefined();
      if (dockerCreate === undefined) {
        throw new Error("expected docker create invocation");
      }
      const appsDir = path.join(realRoot, "apps");
      const bindValues = extractFlagValues(dockerCreate.args, "-v");
      expect(bindValues.some((value) => value.startsWith(`${appsDir}:`))).toBe(true);
      expect(bindValues.filter((value) => value.startsWith(`${appsDir}/`))).toEqual([]);
      expect(extractFlagValues(dockerCreate.args, "--workdir")).toEqual([
        toDockerPath(projectDir, path),
      ]);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("leaves the existing container alone when create loses a name conflict", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create") {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            'Conflict. The container name "/supabase_edge_runtime_test-project" is already in use',
        };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig('project_id = "test-project"\n');
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      const steps = deployMockState.runCalls.map((call) => call.args.slice(0, 2));
      const createIndex = steps.findIndex(([first]) => first === "create");
      expect(createIndex).toBeGreaterThan(-1);
      expect(
        steps
          .slice(createIndex + 1)
          .some(([first, second]) => first === "container" && second === "rm"),
      ).toBe(false);
    });
  });

  it.live("removes the created container when the bootstrap copy fails", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "cp") {
        return { exitCode: 1, stdout: "", stderr: "cp target is gone" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig('project_id = "test-project"\n');
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(
        "failed to copy edge runtime main service into container: cp target is gone",
      );
      const steps = deployMockState.runCalls.map((call) => call.args.slice(0, 2));
      const createIndex = steps.findIndex(([first]) => first === "create");
      expect(createIndex).toBeGreaterThan(-1);
      expect(steps.some(([first]) => first === "start")).toBe(false);
      expect(
        steps
          .slice(createIndex + 1)
          .some(([first, second]) => first === "container" && second === "rm"),
      ).toBe(true);
    });
  });

  it.effect(
    "binds per-function deno.json scope targets outside a nested project repository",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const processControl = mockQueuedProcessControl();
      const childSpawner = mockDockerLogSpawner([{ pending: true }]);

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = tempRoot.current;
        const projectRoot = path.join(workspaceRoot, "infra", "my-project");
        const rootDenoJson = path.join(workspaceRoot, "deno.json");
        const libsDir = path.join(workspaceRoot, "libs");

        yield* fs.makeDirectory(path.join(workspaceRoot, ".git"), { recursive: true });
        yield* writeProjectFile(path.join("infra", "my-project", ".git"), "gitdir: ignored\n");
        yield* writeProjectFile(
          "deno.json",
          '{"workspace":["./libs/*","./infra/*/supabase/functions/*"],"imports":{"@acme/thing":"./libs/thing/index.ts"}}',
        );
        yield* writeProjectFile(
          path.join("infra", "my-project", "supabase", "config.toml"),
          'project_id = "test-project"\n',
        );
        yield* writeProjectFile(
          path.join("libs", "thing", "deno.json"),
          '{"name":"@acme/thing","version":"1.0.0","exports":"./index.ts"}',
        );
        yield* writeProjectFile(path.join("libs", "thing", "index.ts"), "export const thing = 1\n");
        const functionRelative = path.join("infra", "my-project", "supabase", "functions", "hello");
        yield* writeProjectFile(
          path.join(functionRelative, "index.ts"),
          'import { thing } from "@acme/thing"\nDeno.serve(() => new Response(String(thing)))\n',
        );
        const sharedDenoJson =
          '{"imports":{"@std/assert":"jsr:@std/assert@1"},"scopes":{"__local":{"__workspace":"../../../../../deno.json","__libs":"../../../../../libs"}}}';
        yield* writeProjectFile(path.join(functionRelative, "deno.json"), sharedDenoJson);
        const worldRelative = path.join("infra", "my-project", "supabase", "functions", "world");
        yield* writeProjectFile(
          path.join(worldRelative, "index.ts"),
          'import { thing } from "@acme/thing"\nDeno.serve(() => new Response(String(thing)))\n',
        );
        yield* writeProjectFile(path.join(worldRelative, "deno.json"), sharedDenoJson);

        const resolvedWorkspaceRoot = yield* fs.realPath(workspaceRoot);
        const resolvedLibsDir = yield* fs.realPath(libsDir);
        const watchedFunctionsDir = path.join(projectRoot, "supabase", "functions");
        const fileWatcher = mockFileWatcher([watchedFunctionsDir]);
        const { layer, out } = setupServe({
          childSpawner,
          fileWatcher,
          processControl,
          workdir: projectRoot,
        });
        const fiber = yield* functionsServe(baseFlags()).pipe(
          Effect.provide(layer),
          Effect.forkChild({ startImmediately: true }),
        );

        yield* fileWatcher.awaitExpectedWatch;

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create invocation");
        }
        const bindValues = extractFlagValues(dockerRun.args, "-v");
        const resolvedRootDenoJson = yield* fs.realPath(rootDenoJson);
        expect(bindValues).toContain(
          `${resolvedRootDenoJson}:${toDockerPath(rootDenoJson, path)}:ro`,
        );
        expect(bindValues).toContain(`${resolvedLibsDir}:${toDockerPath(libsDir, path)}:ro`);
        const rootDenoJsonWarn = `WARN: Mounting import map scope target outside the project root: ${resolvedRootDenoJson}\n`;
        const libsWarn = `WARN: Mounting import map scope target outside the project root: ${resolvedLibsDir}\n`;
        expect(out.rawChunks.filter((chunk) => chunk.text === rootDenoJsonWarn)).toEqual([
          { text: rootDenoJsonWarn, stream: "stderr" },
        ]);
        expect(out.rawChunks.filter((chunk) => chunk.text === libsWarn)).toEqual([
          { text: libsWarn, stream: "stderr" },
        ]);
        const watchedPaths = fileWatcher.watchCalls.map((call) => call.path);
        expect(watchedPaths).toContain(watchedFunctionsDir);
        expect(watchedPaths).not.toContain(resolvedWorkspaceRoot);
        expect(watchedPaths).not.toContain(resolvedLibsDir);
        expect(fileWatcher.watchCalls).toContainEqual(
          expect.objectContaining({ path: watchedFunctionsDir, recursive: true }),
        );

        processControl.signal("SIGINT");
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live(
    "does not let an ancestor project's deno.json get misattributed to this project's own function when --workdir names a config-less subdirectory of it",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nestedWorkdir = path.join(tempRoot.current, "nested", "dir");
        // Ancestor project: a config.toml plus a function with an entrypoint
        // and a deno.json, at the same slug the sub-project below serves.
        yield* writeCliConfig('project_id = "ancestor-project"\n');
        yield* writeFunctionFile(
          "hello",
          "index.ts",
          'Deno.serve(() => new Response("ancestor"))\n',
        );
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        // The sub-project has its own entrypoint but no deno.json or
        // config.toml, making it "config-less" relative to the ancestor.
        yield* fs.makeDirectory(path.join(nestedWorkdir, "supabase", "functions", "hello"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(nestedWorkdir, "supabase", "functions", "hello", "index.ts"),
          "Deno.serve(() => new Response())\n",
        );

        const { layer } = setupServe({ childSpawner, workdir: nestedWorkdir });
        yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        const functionsConfigEntry = envs.find((entry) =>
          entry.startsWith("SUPABASE_INTERNAL_FUNCTIONS_CONFIG="),
        );
        expect(functionsConfigEntry).toBeDefined();
        if (functionsConfigEntry === undefined) {
          throw new Error("missing functions config env");
        }
        const functionsConfig = yield* decodeFunctionsContainerConfig(
          functionsConfigEntry.slice("SUPABASE_INTERNAL_FUNCTIONS_CONFIG=".length),
        );
        // "hello" is still served, just with no import map, since the
        // ancestor's deno.json must never be borrowed for it.
        expect(functionsConfig).toHaveProperty("hello");
        expect(functionsConfig.hello).not.toHaveProperty("importMapPath");
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("restarts the runtime when watched files change", () => {
    const fileWatcher = mockFileWatcher();
    const childSpawner = mockDockerLogSpawner([
      { pending: true },
      { exitCode: 1, stderr: "docker logs exited with 1" },
    ]);

    return Effect.gen(function* () {
      const firstCreate = yield* Deferred.make<void>();
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create") {
          return Deferred.succeed(firstCreate, undefined).pipe(
            Effect.as({ exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" }),
          );
        }
        if (args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer, out } = setupServe({ fileWatcher, childSpawner });
      const fiber = yield* functionsServe(baseFlags()).pipe(
        Effect.provide(layer),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(firstCreate);

      fileWatcher.emit([
        {
          path: path.join(tempRoot.current, "supabase", "functions", "hello", "index.ts"),
          type: "update",
        },
        {
          path: path.join(tempRoot.current, "supabase", "functions", "hello", "helper.ts"),
          type: "create",
        },
      ]);

      const error = yield* Fiber.join(fiber).pipe(Effect.flip);
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("docker logs exited with 1");
      }

      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(2);
      // Prints the fsnotify op token (WRITE/CREATE/REMOVE), not the
      // internal event-type name.
      expect(out.stderrText).toContain(
        `File change detected: ${path.join(tempRoot.current, "supabase", "functions", "hello", "index.ts")} (WRITE)`,
      );
      expect(out.stderrText).toContain(
        `File change detected: ${path.join(tempRoot.current, "supabase", "functions", "hello", "helper.ts")} (CREATE)`,
      );

      // The restart wrapper reloads Kong after each successful bring-up:
      // once for the initial start, once for the file-change-triggered restart.
      expect(
        deployMockState.runCalls.filter(
          (call) =>
            call.command === "docker" &&
            call.args[0] === "exec" &&
            call.args.includes("supabase_kong_test-project") &&
            call.args.includes("reload"),
        ),
      ).toHaveLength(2);
    }).pipe(Effect.provide(BunServices.layer));
  });

  const dockerRestartHandler = (command: string, args: ReadonlyArray<string>) => {
    if (command !== "docker") {
      throw new Error(`unexpected process: ${command}`);
    }
    if (args[0] === "container" && (args[1] === "inspect" || args[1] === "rm")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
      return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
    }
    if (args[0] === "exec") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected docker args: ${args.join(" ")}`);
  };

  const restartPolicies = () =>
    deployMockState.runCalls
      .filter((call) => call.command === "docker" && call.args[0] === "create")
      .map((call) => call.args.join(" ").match(/--policy=(\S+)/)?.[1]);

  const restartOnce = Effect.fnUntraced(function* (
    change: Effect.Effect<void, PlatformError.PlatformError>,
  ) {
    const firstCreate = yield* Deferred.make<void>();
    deployMockState.runHandler = (command, args) =>
      args[0] === "create"
        ? Deferred.succeed(firstCreate, undefined).pipe(
            Effect.as(dockerRestartHandler(command, args)),
          )
        : dockerRestartHandler(command, args);
    const path = yield* Path.Path;
    const fileWatcher = mockFileWatcher();
    const childSpawner = mockDockerLogSpawner([
      { pending: true },
      { exitCode: 1, stderr: "docker logs exited with 1" },
    ]);
    const { layer } = setupServe({ fileWatcher, childSpawner });
    const fiber = yield* functionsServe(baseFlags()).pipe(
      Effect.provide(layer),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(firstCreate);
    yield* change;
    fileWatcher.emit([
      {
        path: path.join(tempRoot.current, "supabase", "functions", "hello", "index.ts"),
        type: "update",
      },
    ]);
    yield* Fiber.join(fiber).pipe(Effect.flip);
  });

  it.live("re-reads the project .env on each restart", () =>
    Effect.gen(function* () {
      yield* writeCliConfig(
        ['project_id = "test-project"', "[edge_runtime]", 'policy = "env(EDGE_POLICY)"', ""].join(
          "\n",
        ),
      );
      yield* writeProjectFile("supabase/.env", "EDGE_POLICY=per_worker\n");
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      yield* restartOnce(writeProjectFile("supabase/.env", "EDGE_POLICY=oneshot\n"));

      expect(restartPolicies()).toEqual(["per_worker", "oneshot"]);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("re-reads config.toml on each restart", () =>
    Effect.gen(function* () {
      yield* writeCliConfig(
        ['project_id = "test-project"', "[edge_runtime]", 'policy = "per_worker"', ""].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      yield* restartOnce(
        writeCliConfig(
          ['project_id = "test-project"', "[edge_runtime]", 'policy = "oneshot"', ""].join("\n"),
        ),
      );

      expect(restartPolicies()).toEqual(["per_worker", "oneshot"]);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("stops serving cleanly on a process signal", () => {
    const processControl = mockQueuedProcessControl();
    const childSpawner = mockDockerLogSpawner([{ pending: true }]);
    const telemetry = mockCommandTelemetry();

    return Effect.gen(function* () {
      const created = yield* Deferred.make<void>();
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create") {
          return Deferred.succeed(created, undefined).pipe(
            Effect.as({ exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" }),
          );
        }
        if (args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer, out } = setupServe({ processControl, childSpawner });
      const fiber = yield* functionsServe(baseFlags()).pipe(
        Effect.provide(layer),
        telemetry.provide,
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(created);
      processControl.signal("SIGINT");

      const exit = yield* Fiber.await(fiber);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        out.stdoutText
          .replaceAll("\u001b[1m", "")
          .replaceAll("\u001b[22m", "")
          .replaceAll("\\", "/"),
      ).toContain("Stopped serving supabase/functions\n");
      expect(yield* telemetry.recorded).toStrictEqual([{ serve_end_reason: "signal" }]);
    });
  });

  it.effect("does not remove the existing runtime when interrupted before startup owns it", () => {
    const processControl = mockQueuedProcessControl();

    return Effect.gen(function* () {
      // Blocks startup at the DB assertion (`container inspect`), the last
      // pre-ownership step before removing the existing container. If JWKS
      // resolution ever moves before this assertion, the pending fetch would
      // hang here and this test would time out waiting for the DB inspect instead.
      const inspecting = yield* Deferred.make<void>();
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return Deferred.succeed(inspecting, undefined).pipe(Effect.andThen(Effect.never));
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        // Intentionally pending — must never be reached before the assertion.
        .mockImplementation(() => Promise.withResolvers<Response>().promise);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchMock.mockRestore();
        }),
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[auth.third_party.workos]",
          "enabled = true",
          'issuer_url = "https://issuer.example.com"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer, out } = setupServe({ processControl });
      const fiber = yield* functionsServe(baseFlags()).pipe(
        Effect.provide(layer),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(inspecting);
      processControl.signal("SIGINT");

      const exit = yield* Fiber.await(fiber);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        deployMockState.runCalls.some(
          (call) =>
            call.command === "docker" &&
            call.args[0] === "container" &&
            call.args[1] === "rm" &&
            call.args.includes("supabase_edge_runtime_test-project"),
        ),
      ).toBe(false);
      // No remote JWKS request either — JWKS resolves only after the DB
      // assertion succeeds.
      expect(fetchMock).not.toHaveBeenCalled();
      expect(out.stdoutText).toContain("Stopped serving");
    });
  });

  it.effect(
    "cleans up staged secrets when interrupted while reloading Kong after a successful bring-up",
    () => {
      const processControl = mockQueuedProcessControl();
      const childSpawner = mockDockerLogSpawner([{ pending: true }]);

      return Effect.gen(function* () {
        const reloadingKong = yield* Deferred.make<void>();
        deployMockState.runHandler = (command, args) => {
          if (command !== "docker") {
            throw new Error(`unexpected process: ${command}`);
          }
          if (args[0] === "container" && args[1] === "inspect") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "container" && args[1] === "rm") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
            return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
          }
          if (args[0] === "exec") {
            // Hangs Kong reload so the interrupt lands after bring-up succeeds
            // (secrets staged, runtime started) but before `reloadKong` returns.
            return Deferred.succeed(reloadingKong, undefined).pipe(Effect.andThen(Effect.never));
          }
          throw new Error(`unexpected docker args: ${args.join(" ")}`);
        };

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stagingDir = path.join(
          tempRoot.current,
          "supabase",
          ".temp",
          "start-secrets",
          "supabase_edge_runtime_test-project",
        );
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ processControl, childSpawner });
        const fiber = yield* functionsServe(baseFlags()).pipe(
          Effect.provide(layer),
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.await(reloadingKong);
        expect(yield* fs.exists(stagingDir)).toBe(true);
        processControl.signal("SIGINT");

        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);

        expect(
          deployMockState.runCalls.some(
            (call) =>
              call.command === "docker" &&
              call.args[0] === "container" &&
              call.args[1] === "rm" &&
              call.args.includes("supabase_edge_runtime_test-project"),
          ),
        ).toBe(true);
        expect(yield* fs.exists(stagingDir)).toBe(false);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  describe("shutdown vs. container-exit outcomes", () => {
    function baseDockerRunHandler() {
      return (command: string, args: ReadonlyArray<string>) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        // The plain pre-create DB check and stale-container removal, never the
        // `--format`-qualified `inspectContainerState` calls: those go through
        // `childSpawner`, the same `ChildProcessSpawner` `docker logs -f` uses.
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };
    }

    // Models `inspectContainerState`'s `docker container inspect --format {{json .State}}` reply.
    function inspectStateBehavior(
      running: boolean,
      exitCode = 0,
      oomKilled = false,
    ): LogProcessBehavior {
      return {
        exitCode: 0,
        stdout: `{"Status":"${running ? "running" : "exited"}","Running":${running},"ExitCode":${exitCode},"OOMKilled":${oomKilled}}`,
        stderr: "",
      };
    }

    function containerInspectCalls(childSpawner: ReturnType<typeof mockDockerLogSpawner>) {
      return childSpawner.spawned.filter(
        (call) =>
          call.command === "docker" && call.args[0] === "container" && call.args[1] === "inspect",
      );
    }

    const writeHelloFunction = Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');
    });

    it.live(
      "exits cleanly when a shutdown signal and a docker-logs failure land in the same tick (Windows console-signal tie-break)",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const processControl = mockQueuedProcessControl();
        // Signaling from `onSpawn` fires the instant the mocked `docker logs -f` spawns,
        // forcing the shutdown signal and its failure into the same tick.
        const childSpawner = mockDockerLogSpawner([
          {
            exitCode: 1,
            stderr: "docker logs killed by signal",
            onSpawn: () => Effect.sync(() => processControl.signal("SIGINT")),
          },
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ processControl, childSpawner });
          const fiber = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            Effect.forkChild({ startImmediately: true }),
          );

          const exit = yield* Fiber.await(fiber);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(
            out.stdoutText
              .replaceAll("\u001b[1m", "")
              .replaceAll("\u001b[22m", "")
              .replaceAll("\\", "/"),
          ).toContain("Stopped serving supabase/functions\n");
        });
      },
    );

    it.live(
      "downgrades a docker-logs failure to a clean shutdown when the signal lands within the grace window",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const processControl = mockQueuedProcessControl();
        const grace = shutdownGraceProbe();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 1, stderr: "docker logs killed by signal" },
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ processControl, childSpawner });
          const fiber = yield* serveWithTimers(baseFlags(), {
            shutdownSignalGracePeriod: grace.period,
          }).pipe(
            Effect.provide(layer),
            grace.provide,
            Effect.forkChild({ startImmediately: true }),
          );

          yield* grace.awaitOpened(fiber);
          processControl.signal("SIGINT");

          const exit = yield* Fiber.await(fiber);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(
            out.stdoutText
              .replaceAll("\u001b[1m", "")
              .replaceAll("\u001b[22m", "")
              .replaceAll("\\", "/"),
          ).toContain("Stopped serving supabase/functions\n");
        });
      },
    );

    it.live(
      "downgrades a startup failure to a clean shutdown when the signal lands within the grace window",
      () => {
        const processControl = mockQueuedProcessControl();
        const telemetry = mockCommandTelemetry();
        const grace = shutdownGraceProbe();

        return Effect.gen(function* () {
          deployMockState.runHandler = (command, args) => {
            if (command !== "docker") {
              throw new Error(`unexpected process: ${command}`);
            }
            if (args[0] === "container" && args[1] === "inspect") {
              return {
                exitCode: 1,
                stdout: "",
                stderr: "Error: No such container: supabase_db_test-project",
              };
            }
            throw new Error(`unexpected docker args: ${args.join(" ")}`);
          };
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ processControl });
          const fiber = yield* serveWithTimers(baseFlags(), {
            shutdownSignalGracePeriod: grace.period,
          }).pipe(
            Effect.provide(layer),
            telemetry.provide,
            grace.provide,
            Effect.forkChild({ startImmediately: true }),
          );

          yield* grace.awaitOpened(fiber);
          processControl.signal("SIGINT");

          const exit = yield* Fiber.await(fiber);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(
            out.stdoutText
              .replaceAll("\u001b[1m", "")
              .replaceAll("\u001b[22m", "")
              .replaceAll("\\", "/"),
          ).toContain("Stopped serving supabase/functions\n");
          expect(yield* telemetry.recorded).toStrictEqual([{ serve_end_reason: "signal" }]);
        });
      },
    );

    it.live(
      "still fails with a tagged error when the container crashes with a non-zero exit code",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        // `docker logs -f` itself exits 0 (the container it tails stopped), so
        // `streamContainerLogs` inspects the container's own exit code next.
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 1),
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.flip,
          );

          expect(error).toBeInstanceOf(EdgeRuntimeContainerCrashedError);
          if (error instanceof EdgeRuntimeContainerCrashedError) {
            expect(error.exitCode).toBe(1);
            expect(error.message).toContain("supabase_edge_runtime_test-project");
            expect(error.message).toContain("exit 1");
            // A runtime we launched died on its own: our bug, not the user's,
            // and specifically not `unknown`.
            expect(error[ErrorActionabilityId]).toEqual(actionability.runtimeCrash);
          }
          expect(yield* telemetry.recorded).toStrictEqual([
            { serve_end_reason: "container_crashed", edge_runtime_exit_code: 1 },
          ]);
        });
      },
    );

    it.effect.each([143, 15])(
      "ends the session successfully, with a distinct message, when a supervisor tears the container down (exit %d)",
      (exitCode) => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, exitCode),
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ childSpawner });
          const exit = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.exit,
          );

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stdoutText).toContain(`Edge Runtime container stopped (exit ${exitCode}).`);
          expect(out.stdoutText).toContain("Stopped serving");
          expect(yield* telemetry.recorded).toStrictEqual([
            { serve_end_reason: "container_stopped", edge_runtime_exit_code: exitCode },
          ]);
        });
      },
    );

    it.live(
      "records the shutdown signal, not a crash, when a signal lands within the grace window of a container crash",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const processControl = mockQueuedProcessControl();
        const telemetry = mockCommandTelemetry();
        const grace = shutdownGraceProbe();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 1),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ processControl, childSpawner });
          const fiber = yield* serveWithTimers(baseFlags(), {
            shutdownSignalGracePeriod: grace.period,
          }).pipe(
            Effect.provide(layer),
            telemetry.provide,
            grace.provide,
            Effect.forkChild({ startImmediately: true }),
          );

          yield* grace.awaitOpened(fiber);
          processControl.signal("SIGINT");

          const exit = yield* Fiber.await(fiber);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(containerInspectCalls(childSpawner)).toHaveLength(1);
          expect(yield* telemetry.recorded).toStrictEqual([{ serve_end_reason: "signal" }]);
        });
      },
    );

    it.live(
      "still fails as an internal runtime crash for a real crash signal (SIGSEGV, 139)",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 139),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(EdgeRuntimeContainerCrashedError);
          if (error instanceof EdgeRuntimeContainerCrashedError) {
            expect(error.exitCode).toBe(139);
            expect(error[ErrorActionabilityId]).toEqual(actionability.runtimeCrash);
          }
        });
      },
    );

    it.live(
      "fails as an out-of-memory kill, without retrying, when the container is OOM-killed (exit 137)",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 137, true),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(EdgeRuntimeContainerCrashedError);
          if (error instanceof EdgeRuntimeContainerCrashedError) {
            expect(error.exitCode).toBe(137);
            expect(error.oomKilled).toBe(true);
            expect(error.suggestion).toBe(SUGGEST_CONTAINER_MEMORY_LIMIT);
            expect(error[ErrorActionabilityId]).toEqual({
              ...actionability.resourceLimit,
              fingerprint_suffix: "out_of_memory",
            });
          }
          // An out-of-memory kill never comes back, so it fails on the first inspect
          // instead of paying the re-inspect delay a non-OOM kill needs.
          expect(containerInspectCalls(childSpawner)).toHaveLength(1);
        });
      },
    );

    it.live(
      "fails as unattributable, after one re-inspect, when the container is killed from outside the CLI and stays gone (exit 137)",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 137, false),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* serveWithTimers(baseFlags(), {
            dockerLogRetryDelay: Duration.millis(1),
          }).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(EdgeRuntimeContainerCrashedError);
          if (error instanceof EdgeRuntimeContainerCrashedError) {
            expect(error.exitCode).toBe(137);
            expect(error.oomKilled).toBe(false);
            expect(error.suggestion).toBeUndefined();
            const declaration = error[ErrorActionabilityId];
            expect(declaration).toEqual({
              ...actionability.unknown,
              fingerprint_suffix: "container_killed",
            });
            expect(declaration.error_kind).not.toBe("internal_bug");
          }
          // A kill the CLI can't attribute gets one re-inspect before failing, to
          // distinguish it from a `supabase stop` force-kill the prune hasn't caught up to.
          expect(containerInspectCalls(childSpawner)).toHaveLength(2);
        });
      },
    );

    it.live(
      "ends the session normally when a force-killed container is pruned before the re-inspect can run",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 137, false),
          {
            exitCode: 1,
            stderr:
              "Error response from daemon: No such container: supabase_edge_runtime_test-project",
          },
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ childSpawner });
          const exit = yield* serveWithTimers(baseFlags(), {
            dockerLogRetryDelay: Duration.millis(1),
          }).pipe(Effect.provide(layer), Effect.exit);

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stdoutText).toContain("Edge Runtime container is no longer available.");
          expect(out.stdoutText).toContain("Stopped serving");
          expect(containerInspectCalls(childSpawner)).toHaveLength(2);
        });
      },
    );

    it.effect(
      "ends the session normally, with a distinct message, when the container exits gracefully (exit 0)",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(false, 0),
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ childSpawner });
          const exit = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.exit,
          );

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stdoutText).toContain("Edge Runtime exited (code 0).");
          expect(out.stdoutText).toContain("Stopped serving");
          expect(yield* telemetry.recorded).toStrictEqual([
            { serve_end_reason: "container_exited", edge_runtime_exit_code: 0 },
          ]);
        });
      },
    );

    it.effect(
      "ends the session normally when the container is removed before the follow-up inspect can run",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          {
            exitCode: 1,
            stderr:
              "Error response from daemon: No such container: supabase_edge_runtime_test-project",
          },
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ childSpawner });
          const exit = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.exit,
          );

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stdoutText).toContain("Edge Runtime container is no longer available.");
          expect(out.stdoutText).toContain("Stopped serving");
          expect(yield* telemetry.recorded).toStrictEqual([
            { serve_end_reason: "container_removed" },
          ]);
        });
      },
    );

    it.effect("records only the final end, not the watched-file restart before it", () => {
      deployMockState.runHandler = baseDockerRunHandler();
      const childSpawner = mockDockerLogSpawner([
        { pending: true },
        { exitCode: 0 },
        inspectStateBehavior(false, 15),
      ]);
      const telemetry = mockCommandTelemetry();
      const restartDebounce = sleepProbe(Duration.millis(500), "restart debounce window");

      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeHelloFunction;
        const functionsDir = path.join(tempRoot.current, "supabase", "functions");
        const fileWatcher = mockFileWatcher([functionsDir], { replay: false });

        const { layer, out } = setupServe({ fileWatcher, childSpawner });
        const fiber = yield* functionsServe(baseFlags()).pipe(
          Effect.provide(layer),
          telemetry.provide,
          restartDebounce.provide,
          Effect.forkChild({ startImmediately: true }),
        );

        yield* fileWatcher.awaitExpectedSubscription;
        fileWatcher.emit([{ path: path.join(functionsDir, "hello", "index.ts"), type: "update" }]);
        yield* restartDebounce.awaitOpened(fiber);
        yield* TestClock.adjust(Duration.millis(500));

        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          deployMockState.runCalls.filter(
            (call) => call.command === "docker" && call.args[0] === "create",
          ),
        ).toHaveLength(2);
        expect(fileWatcher.watchCalls.filter((call) => call.path === functionsDir)).toHaveLength(2);
        expect(out.stdoutText).toContain("Edge Runtime container stopped (exit 15).");
        expect(yield* telemetry.recorded).toStrictEqual([
          { serve_end_reason: "container_stopped", edge_runtime_exit_code: 15 },
        ]);
      }).pipe(Effect.provide(BunServices.layer));
    });

    it.live(
      "re-attaches instead of reporting a graceful exit when docker logs exits 0 but the container is still running",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        // The first `docker logs -f` exit is a stream EOF while the container
        // keeps running; only the second is its real stop.
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0 },
          inspectStateBehavior(true, 0),
          { exitCode: 0 },
          inspectStateBehavior(false, 0),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer, out } = setupServe({ childSpawner });
          const exit = yield* serveWithTimers(baseFlags(), {
            dockerLogRetryDelay: Duration.millis(1),
          }).pipe(Effect.provide(layer), Effect.exit);

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(out.stdoutText).toContain("Stopped serving");
          expect(
            childSpawner.spawned.filter(
              (call) => call.command === "docker" && call.args[0] === "logs",
            ),
          ).toHaveLength(2);
          expect(containerInspectCalls(childSpawner)).toHaveLength(2);
        });
      },
    );

    it.live(
      "re-attaches on the second consecutive-since timestamp when logs resume with progress",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 0, stdout: "2024-01-01T00:00:00.000000000Z hello\n" },
          inspectStateBehavior(true, 0),
          { exitCode: 0 },
          inspectStateBehavior(false, 0),
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const exit = yield* serveWithTimers(baseFlags(), {
            dockerLogRetryDelay: Duration.millis(1),
          }).pipe(Effect.provide(layer), Effect.exit);

          expect(Exit.isSuccess(exit)).toBe(true);
          const logsCalls = childSpawner.spawned.filter(
            (call) => call.command === "docker" && call.args[0] === "logs",
          );
          expect(logsCalls).toHaveLength(2);
          expect(logsCalls[0]?.args).not.toContain("--since");
          expect(logsCalls[1]?.args).toContain("--since");
          expect(logsCalls[1]?.args).toContain("2024-01-01T00:00:00.000000000Z");
        });
      },
    );

    it.live(
      "fails with a tagged error after repeatedly losing the log stream while the container stays running",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const reattachPair: ReadonlyArray<LogProcessBehavior> = [
          { exitCode: 1, stderr: "docker logs connection reset" },
          inspectStateBehavior(true, 0),
        ];
        const childSpawner = mockDockerLogSpawner(
          Array.from({ length: 6 }, () => reattachPair).flat(),
        );
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* serveWithTimers(baseFlags(), {
            dockerLogRetryDelay: Duration.millis(1),
          }).pipe(Effect.provide(layer), telemetry.provide, Effect.flip);

          expect(error).toBeInstanceOf(EdgeRuntimeLogStreamLostError);
          if (error instanceof EdgeRuntimeLogStreamLostError) {
            expect(error.containerId).toBe("supabase_edge_runtime_test-project");
            expect(error.message).toContain("supabase_edge_runtime_test-project");
            expect(error.message).toContain("5 times");
          }
          expect(childSpawner.maxLiveHandles).toBe(1);
          expect(yield* telemetry.recorded).toStrictEqual([]);
        });
      },
    );

    it.live(
      "classifies an unreachable docker daemon as user-actionable rather than unknown",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          {
            exitCode: 1,
            stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
          },
        ]);

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(DockerLogsStreamError);
          if (error instanceof DockerLogsStreamError) {
            expect(error.daemonDown).toBe(true);
            expect(error[ErrorActionabilityId]).toEqual({
              ...actionability.dockerNotRunning,
              fingerprint_suffix: "docker_not_running",
            });
          }
        });
      },
    );

    it.live(
      "reports an out-of-memory kill when the log stream errors instead of ending cleanly",
      () => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 1, stderr: "docker logs connection reset" },
          inspectStateBehavior(false, 137, true),
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.flip,
          );

          expect(error).toBeInstanceOf(DockerLogsStreamError);
          if (error instanceof DockerLogsStreamError) {
            expect(error.oomKilled).toBe(true);
            expect(error.daemonDown).toBe(false);
            expect(error.suggestion).toBe(SUGGEST_CONTAINER_MEMORY_LIMIT);
            expect(error[ErrorActionabilityId]).toEqual({
              ...actionability.resourceLimit,
              fingerprint_suffix: "out_of_memory",
            });
          }
          expect(yield* telemetry.recorded).toStrictEqual([
            { serve_end_reason: "container_crashed", edge_runtime_exit_code: 137 },
          ]);
        });
      },
    );

    it.live.each([0, 15])(
      "fails with the log-stream error without recording a crash when the stopped container exited with %d",
      (containerExitCode) => {
        deployMockState.runHandler = baseDockerRunHandler();
        const childSpawner = mockDockerLogSpawner([
          { exitCode: 1, stderr: "docker logs connection reset" },
          inspectStateBehavior(false, containerExitCode),
        ]);
        const telemetry = mockCommandTelemetry();

        return Effect.gen(function* () {
          yield* writeHelloFunction;

          const { layer } = setupServe({ childSpawner });
          const error = yield* functionsServe(baseFlags()).pipe(
            Effect.provide(layer),
            telemetry.provide,
            Effect.flip,
          );

          expect(error).toBeInstanceOf(DockerLogsStreamError);
          if (error instanceof DockerLogsStreamError) {
            expect(error.message).toBe("docker logs connection reset");
            expect(error.oomKilled).toBe(false);
          }
          expect(yield* telemetry.recorded).toStrictEqual([]);
        });
      },
    );

    it.live("still fails when the edge runtime container never comes up", () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create") {
          return { exitCode: 1, stdout: "", stderr: "failed to create container" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      return Effect.gen(function* () {
        yield* writeHelloFunction;

        const { layer } = setupServe({});
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("failed to create container");
        }
      });
    });
  });

  it.live("passes inspect, debug, and custom network settings through to edge-runtime", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "inspect failed" }]);

    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({
        debug: true,
        networkId: Option.some("custom-network"),
        childSpawner,
      });

      const error = yield* functionsServe(
        baseFlags({
          inspectMode: Option.some("wait"),
          inspectMain: true,
        }),
      ).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("inspect failed");
      }

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      expect(dockerRun.args).toContain("--network");
      expect(dockerRun.args).toContain("custom-network");
      expect(dockerRun.args).toContain("-p");
      expect(dockerRun.args).toContain("8083:8083");

      const commandScript = dockerRun.args[dockerRun.args.length - 1] ?? "";
      expect(commandScript).toContain("--inspect-wait=0.0.0.0:8083");
      expect(commandScript).toContain("--inspect-main");
      expect(commandScript).toContain("--verbose");

      const envs = yield* extractDockerEnvEntries(dockerRun);
      expect(envs).toContain("SUPABASE_INTERNAL_DEBUG=true");
      expect(envs).toContain("SUPABASE_INTERNAL_WALLCLOCK_LIMIT_SEC=0");
      expect(deployMockState.networkCalls).toEqual([
        { networkMode: "custom-network", projectId: "test-project" },
      ]);
    });
  });

  it.live("injects the Deno runtime template without the TypeScript-only preamble", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "template logs failed" }]);

    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe({ childSpawner });
      yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const commandScript = dockerRun.args[dockerRun.args.length - 1] ?? "";
      expect(commandScript).toBe(
        "exec edge-runtime start --main-service=/root --port=8081 --policy=per_worker\n",
      );

      const cp = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "cp",
      );
      expect(cp).toBeDefined();
      if (cp === undefined) {
        throw new Error("expected docker cp call");
      }
      const cpOptions: unknown = cp.options;
      const stdin =
        typeof cpOptions === "object" && cpOptions !== null && "stdin" in cpOptions
          ? cpOptions.stdin
          : undefined;
      // Narrows the mock-recorded `unknown`; the `instanceof Uint8Array` check still guards.
      const isCpArchiveStream = (value: unknown): value is Stream.Stream<Uint8Array> =>
        Stream.isStream(value);
      expect(isCpArchiveStream(stdin)).toBe(true);
      if (!isCpArchiveStream(stdin)) return yield* Effect.die("docker cp stdin was not a stream");
      const chunks = yield* Stream.runCollect(stdin);
      const archiveBytes = chunks[0];
      if (!(archiveBytes instanceof Uint8Array)) {
        return yield* Effect.die("docker cp stdin did not contain archive bytes");
      }
      const files = yield* Effect.promise(() => new Bun.Archive(archiveBytes).files());
      const mainService = files.get("root/index.ts");
      if (mainService === undefined) {
        return yield* Effect.die("docker cp archive did not contain root/index.ts");
      }
      const template = yield* Effect.promise(() => mainService.text());
      expect(template.length).toBeGreaterThan(0);
      expect(template).not.toContain("@ts-nocheck");
      expect(template).not.toContain("declare const Deno");
      expect(template).not.toContain("declare const EdgeRuntime");
      expect(commandScript).not.toContain("@ts-nocheck");
    });
  });

  it.live("maps the configured inspector_port to the container inspector port", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const childSpawner = mockDockerLogSpawner([
      { exitCode: 1, stderr: "inspect port logs failed" },
    ]);

    return Effect.gen(function* () {
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[edge_runtime]",
          'policy = "per_worker"',
          "inspector_port = 9229",
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe({ childSpawner });
      yield* functionsServe(baseFlags({ inspect: true })).pipe(Effect.provide(layer), Effect.flip);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      expect(dockerRun.args).toContain("-p");
      expect(dockerRun.args).toContain("9229:8083");
      expect(dockerRun.args).not.toContain("8083:8083");
    });
  });

  it.live.each(["workos", "custom.idp"])("fetches remote jwks for an enabled %s", (provider) => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "jwks logs failed" }]);

    return Effect.gen(function* () {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://issuer.example/.well-known/openid-configuration") {
          return Promise.resolve(
            new Response('{"jwks_uri":"https://issuer.example/jwks.json"}', {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (url === "https://issuer.example/jwks.json") {
          return Promise.resolve(
            new Response(
              '{"keys":[{"kty":"RSA","kid":"remote-key","alg":"RS256","use":"sig","n":"abc","e":"AQAB"}]}',
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        }
        return Promise.reject(new Error(`unexpected fetch url: ${url}`));
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchMock.mockRestore();
        }),
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          `[auth.third_party.${provider}]`,
          "enabled = true",
          'issuer_url = "https://issuer.example"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({ childSpawner, fetch: fetchMock });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("jwks logs failed");
      }

      expect(fetchMock).toHaveBeenCalledTimes(2);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const envs = yield* extractDockerEnvEntries(dockerRun);
      const jwks = envs.find((entry) => entry.startsWith("SUPABASE_JWKS="));
      expect(jwks).toBeDefined();
      if (jwks === undefined) {
        throw new Error("missing SUPABASE_JWKS");
      }

      expect(yield* decodeJwks(jwks.slice("SUPABASE_JWKS=".length))).toEqual({
        keys: expect.arrayContaining([
          expect.objectContaining({ kid: "remote-key" }),
          expect.objectContaining({ kid: "b81269f1-21d8-4f2e-b719-c2240a840d90" }),
          expect.objectContaining({ kty: "oct" }),
        ]),
      });
    });
  });

  it.live("fails before starting the runtime when two issuers publish the same kid", () =>
    Effect.gen(function* () {
      deployMockState.runHandler = (command, args) => {
        if (command === "docker" && args[0] === "container") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected process: ${command} ${args.join(" ")}`);
      };
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const issuer = new URL(url).origin;
        const body = url.endsWith("/.well-known/openid-configuration")
          ? { jwks_uri: `${issuer}/jwks.json` }
          : { keys: [{ kty: "RSA", kid: "remote-key", n: issuer, e: "AQAB" }] };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchMock.mockRestore();
        }),
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[auth.third_party.workos]",
          "enabled = true",
          'issuer_url = "https://issuer.example"',
          "",
          "[auth.third_party.custom.keycloak]",
          "enabled = true",
          'issuer_url = "https://keycloak.example/realms/demo"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe({ fetch: fetchMock });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(RemoteJwksKidCollisionError);
      expect(error.message).toBe(
        'Invalid config: auth.third_party.workos and auth.third_party.custom.keycloak both publish a signing key with kid "remote-key". Disable one of them.',
      );
      expect(deployMockState.runCalls.some((call) => call.args[0] === "create")).toBe(false);
      expect(
        deployMockState.runCalls.some(
          (call) => call.args[0] === "container" && call.args[1] === "rm",
        ),
      ).toBe(false);
    }),
  );

  it.live("keeps a named provider's keys and warns when a custom issuer's JWKS fetch fails", () =>
    Effect.gen(function* () {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") throw new Error(`unexpected process: ${command}`);
        if (args[0] === "container") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") return { exitCode: 0, stdout: "", stderr: "" };
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };
      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "jwks logs failed" }]);
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.startsWith("https://issuer.example/")) {
          return Promise.reject(new Error("keycloak is down"));
        }
        const body = url.endsWith("/.well-known/openid-configuration")
          ? { jwks_uri: "https://issuer.example/jwks.json" }
          : { keys: [{ kty: "RSA", kid: "workos-key", n: "abc", e: "AQAB" }] };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchMock.mockRestore();
        }),
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[auth.third_party.workos]",
          "enabled = true",
          'issuer_url = "https://issuer.example"',
          "",
          "[auth.third_party.custom.keycloak]",
          "enabled = true",
          'issuer_url = "https://keycloak.example/realms/demo"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer, out } = setupServe({ childSpawner, fetch: fetchMock });
      yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      if (dockerRun === undefined) throw new Error("expected docker create call");
      const jwks = (yield* extractDockerEnvEntries(dockerRun)).find((entry) =>
        entry.startsWith("SUPABASE_JWKS="),
      );
      if (jwks === undefined) throw new Error("missing SUPABASE_JWKS");
      expect((yield* decodeJwks(jwks.slice("SUPABASE_JWKS=".length))).keys).toContainEqual(
        expect.objectContaining({ kid: "workos-key" }),
      );
      expect(
        out.rawChunks.filter(
          ({ text }) =>
            text === "Setting up Edge Functions runtime...\n" ||
            text.startsWith("Unable to refresh third-party JWKS"),
        ),
      ).toEqual([
        { stream: "stderr", text: "Setting up Edge Functions runtime...\n" },
        {
          stream: "stderr",
          text: "Unable to refresh third-party JWKS: auth.third_party.custom.keycloak: Failed to fetch https://keycloak.example/realms/demo/.well-known/openid-configuration. Skipping that issuer's signing keys.\n",
        },
      ]);
    }),
  );

  it.live(
    "falls back to local jwks when remote jwks resolution fails for enabled third-party auth providers",
    () => {
      return Effect.gen(function* () {
        deployMockState.runHandler = (command, args) => {
          if (command !== "docker") {
            throw new Error(`unexpected process: ${command}`);
          }
          if (args[0] === "container" && args[1] === "inspect") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "container" && args[1] === "rm") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
            return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
          }
          if (args[0] === "exec") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected docker args: ${args.join(" ")}`);
        };

        const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "jwks logs failed" }]);

        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(() => Promise.reject(new Error("oidc discovery failed")));

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            fetchMock.mockRestore();
          }),
        );

        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "",
            "[auth.third_party.workos]",
            "enabled = true",
            'issuer_url = "https://issuer.example"',
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner, fetch: fetchMock });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("jwks logs failed");
        }

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        const jwks = envs.find((entry) => entry.startsWith("SUPABASE_JWKS="));
        expect(jwks).toBeDefined();
        if (jwks === undefined) {
          throw new Error("missing SUPABASE_JWKS");
        }
        expect(yield* decodeJwks(jwks.slice("SUPABASE_JWKS=".length))).toEqual({
          keys: expect.arrayContaining([
            expect.objectContaining({ kid: "b81269f1-21d8-4f2e-b719-c2240a840d90" }),
            expect.objectContaining({ kty: "oct" }),
          ]),
        });
      });
    },
  );

  it.live(
    "does not fail startup on a malformed third-party provider config when auth is disabled",
    () => {
      // Config validation's "required field" check for third-party providers
      // only runs when auth is enabled, and `functions serve`'s JWKS
      // resolution discards its own error unconditionally either way.
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "jwks logs failed" }]);

      return Effect.gen(function* () {
        const fetchMock = vi.spyOn(globalThis, "fetch");

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            fetchMock.mockRestore();
          }),
        );

        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "",
            "[auth]",
            "enabled = false",
            "",
            "[auth.third_party.workos]",
            "enabled = true",
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("jwks logs failed");
        }
        expect(fetchMock).not.toHaveBeenCalled();

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        const jwks = envs.find((entry) => entry.startsWith("SUPABASE_JWKS="));
        expect(jwks).toBeDefined();
        if (jwks === undefined) {
          throw new Error("missing SUPABASE_JWKS");
        }
        expect(yield* decodeJwks(jwks.slice("SUPABASE_JWKS=".length))).toEqual({
          keys: expect.arrayContaining([
            expect.objectContaining({ kid: "b81269f1-21d8-4f2e-b719-c2240a840d90" }),
            expect.objectContaining({ kty: "oct" }),
          ]),
        });
      });
    },
  );

  it.live("includes config-defined edge runtime secrets in the runtime env", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "secrets logs failed" }]);

    return Effect.gen(function* () {
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[edge_runtime]",
          'policy = "per_worker"',
          "inspector_port = 8083",
          "",
          "[edge_runtime.secrets]",
          'FROM_CONFIG = "config-value"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("secrets logs failed");
      }

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const envs = yield* extractDockerEnvEntries(dockerRun);
      expect(envs).toContain("FROM_CONFIG=config-value");
    });
  });

  it.live("uppercases config secret names, skipping empty and unresolved values", () => {
    // Config secret keys are uppercased before the map is read; only entries
    // with a resolved (non-empty) value are kept, skipping empty or
    // still-unresolved `env(VAR)` literals.
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "secrets logs failed" }]);

    return Effect.gen(function* () {
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[edge_runtime.secrets]",
          'my_lower_secret = "keep-me"',
          'EMPTY_SECRET = ""',
          'UNRESOLVED_SECRET = "env(SERVE_SECRET_NEVER_SET)"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("secrets logs failed");
      }

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      expect(dockerRun).toBeDefined();
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }

      const envs = yield* extractDockerEnvEntries(dockerRun);
      expect(envs).toContain("MY_LOWER_SECRET=keep-me");
      expect(envs.some((entry) => entry.startsWith("my_lower_secret="))).toBe(false);
      expect(envs.some((entry) => entry.startsWith("EMPTY_SECRET="))).toBe(false);
      expect(envs.some((entry) => entry.startsWith("UNRESOLVED_SECRET="))).toBe(false);
    });
  });

  it.live("uses the resolved project_id when deriving docker resource names", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

    const envName = "SUPABASE_SERVE_PROJECT_ID";

    return Effect.gen(function* () {
      yield* writeCliConfig([`project_id = "env(${envName})"`, ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("serve logs failed");
      }

      expect(deployMockState.volumeCalls).toEqual([
        {
          volumeName: "supabase_edge_runtime_env-backed-project",
          projectId: "env-backed-project",
        },
      ]);
      expect(deployMockState.networkCalls).toEqual([
        {
          networkMode: "supabase_network_env-backed-project",
          projectId: "env-backed-project",
        },
      ]);
      expect(deployMockState.runCalls).toContainEqual(
        expect.objectContaining({
          command: "docker",
          args: ["container", "inspect", "supabase_db_env-backed-project"],
        }),
      );
    }).pipe((body) => withEnvVar(envName, "env-backed-project", body));
  });

  it.live(
    "prefers the legacy SUPABASE_PROJECT_ID override when deriving docker resource names",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

      return Effect.gen(function* () {
        yield* writeCliConfig(
          [
            'project_id = "config-project"',
            "",
            "[functions.hello]",
            "verify_jwt = true",
            "",
            "[remotes.override]",
            'project_id = "overrideprojectaaaaa"',
            "",
            "[remotes.override.functions.hello]",
            "verify_jwt = false",
            "",
          ].join("\n"),
        );
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({
          childSpawner,
          projectId: Option.some("overrideprojectaaaaa"),
        });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("serve logs failed");
        }

        expect(deployMockState.volumeCalls).toEqual([
          {
            volumeName: "supabase_edge_runtime_overrideprojectaaaaa",
            projectId: "overrideprojectaaaaa",
          },
        ]);
        expect(deployMockState.networkCalls).toEqual([
          {
            networkMode: "supabase_network_overrideprojectaaaaa",
            projectId: "overrideprojectaaaaa",
          },
        ]);
        expect(deployMockState.runCalls).toContainEqual(
          expect.objectContaining({
            command: "docker",
            args: ["container", "inspect", "supabase_db_overrideprojectaaaaa"],
          }),
        );

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        const functionsConfig = envs.find((entry) =>
          entry.startsWith("SUPABASE_INTERNAL_FUNCTIONS_CONFIG="),
        );
        expect(functionsConfig).toBeDefined();
        if (functionsConfig === undefined) {
          throw new Error("missing SUPABASE_INTERNAL_FUNCTIONS_CONFIG");
        }

        expect(
          yield* decodeFunctionsContainerConfig(
            functionsConfig.slice("SUPABASE_INTERNAL_FUNCTIONS_CONFIG=".length),
          ),
        ).toEqual(
          expect.objectContaining({
            hello: expect.objectContaining({
              verifyJWT: false,
            }),
          }),
        );
      });
    },
  );

  it.effect("fails inspect flag conflicts before startup work begins", () => {
    return Effect.gen(function* () {
      const { layer } = setupServe();
      const error = yield* functionsServe(
        baseFlags({
          inspect: true,
          inspectMode: Option.some("run"),
        }),
      ).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain(
          "if any flags in the group [inspect inspect-mode] are set none of the others can be; [inspect inspect-mode] were all set",
        );
      }
      expect(normalizeCliError(error).code).toBe("ServeConfigError");
      expect(deployMockState.runCalls).toHaveLength(0);
      expect(deployMockState.volumeCalls).toHaveLength(0);
      expect(deployMockState.networkCalls).toHaveLength(0);
    });
  });

  it.live("fails when the project config is malformed", () => {
    return Effect.gen(function* () {
      yield* writeCliConfig("not valid toml ][");

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(CliConfigParseError);
      expect(deployMockState.runCalls).toHaveLength(0);
    });
  });

  it.live("fails when the local database is not running", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Error: No such container: supabase_db_test-project",
        };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(ServeLocalDbNotRunningError);
      if (error instanceof ServeLocalDbNotRunningError) {
        expect(error.message).toContain("supabase start is not running.");
        expect(error[ErrorActionabilityId]).toEqual(actionability.startStack);
      }
    });
  });

  it.live("surfaces a down docker daemon as the inspect failure with the install hint", () => {
    // No upfront docker precheck: a down daemon surfaces from the DB
    // container inspect as `failed to inspect service: <connection error>`,
    // with the Docker Desktop install hint attached as a suggestion.
    const daemonDownStderr =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 1, stdout: "", stderr: daemonDownStderr };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(ServeLocalDbInspectError);
      if (error instanceof ServeLocalDbInspectError) {
        expect(error.message).toBe(`failed to inspect service: ${daemonDownStderr}`);
        expect(error.message).not.toContain("failed to run docker");
        expect(error.daemonDown).toBe(true);
        expect(error[ErrorActionabilityId]).toEqual({
          ...actionability.dockerNotRunning,
          fingerprint_suffix: "docker_not_running",
        });
      }
      expect(error).toHaveProperty(
        "suggestion",
        "Docker Desktop is a prerequisite for local development. Follow the official docs to install: https://docs.docker.com/desktop",
      );

      expect(deployMockState.runCalls).toEqual([
        expect.objectContaining({
          command: "docker",
          args: ["container", "inspect", "supabase_db_test-project"],
        }),
      ]);
      expect(deployMockState.volumeCalls).toHaveLength(0);
      expect(deployMockState.networkCalls).toHaveLength(0);
    });
  });

  it.live("keeps the install hint when no container runtime is installed at all", () => {
    // Missing docker/podman binaries are treated the same as a missing
    // daemon socket; the spawn-failure cause must survive into the
    // `failed to inspect service: …` message instead of being blanked.
    const runtimeNotFoundMessage =
      "docker: command not found (podman also not found) — install Docker Desktop or Podman and ensure it is on PATH";
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { failure: new Error(runtimeNotFoundMessage) };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(ServeLocalDbInspectError);
      if (error instanceof ServeLocalDbInspectError) {
        expect(error.message).toBe(`failed to inspect service: ${runtimeNotFoundMessage}`);
        expect(error.message).not.toContain("failed to run docker");
        expect(error.daemonDown).toBe(true);
      }
      expect(error).toHaveProperty(
        "suggestion",
        "Docker Desktop is a prerequisite for local development. Follow the official docs to install: https://docs.docker.com/desktop",
      );
    });
  });

  it.live("fails with the config error, not a docker error, when both are broken", () => {
    deployMockState.runHandler = () => ({
      exitCode: 1,
      stdout: "",
      stderr:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    });

    return Effect.gen(function* () {
      yield* writeCliConfig("not valid toml ][");

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(CliConfigParseError);
      expect(deployMockState.runCalls).toHaveLength(0);
    });
  });

  it.live("makes no remote JWKS request when docker is down", () => {
    // JWKS is fetched only after the DB assertion, so a down daemon's error
    // surfaces immediately without waiting on any OIDC/JWKS request.
    const daemonDownStderr =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 1, stdout: "", stderr: daemonDownStderr };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return Promise.reject(new Error(`unexpected fetch before the DB assertion: ${url}`));
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchMock.mockRestore();
        }),
      );

      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "",
          "[auth.third_party.workos]",
          "enabled = true",
          'issuer_url = "https://issuer.example"',
          "",
        ].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(ServeLocalDbInspectError);
      if (error instanceof ServeLocalDbInspectError) {
        expect(error.message).toBe(`failed to inspect service: ${daemonDownStderr}`);
        expect(error.daemonDown).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.live("fails with the auth config error, not a docker error, when both are broken", () => {
    deployMockState.runHandler = () => ({
      exitCode: 1,
      stdout: "",
      stderr:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    });

    return Effect.gen(function* () {
      yield* writeCliConfig(
        ['project_id = "test-project"', "", "[auth]", 'jwt_secret = "short"', ""].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toBe(
          "Invalid config for auth.jwt_secret. Must be at least 16 characters",
        );
      }
      expect(deployMockState.runCalls).toHaveLength(0);
    });
  });

  it.live("resolves env() config values from root env development files", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "root env logs failed" }]);

    return Effect.gen(function* () {
      yield* writeCliConfig([`project_id = "env(ROOT_PROJECT_ID)"`, ""].join("\n"));
      yield* writeProjectFile(".env.development", "ROOT_PROJECT_ID=root-env-project\n");
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({ childSpawner });
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("root env logs failed");
      }

      expect(deployMockState.volumeCalls).toEqual([
        {
          volumeName: "supabase_edge_runtime_root-env-project",
          projectId: "root-env-project",
        },
      ]);
      expect(deployMockState.networkCalls).toEqual([
        {
          networkMode: "supabase_network_root-env-project",
          projectId: "root-env-project",
        },
      ]);
    }).pipe(
      (body) => withEnvVar("SUPABASE_ENV", "development", body),
      (body) => withConfigEnv({ SUPABASE_ENV: "development" }, body),
    );
  });

  it.live(
    "resolves numeric env() config values from root env development files before decode",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([
        { exitCode: 1, stderr: "root api env logs failed" },
      ]);

      return Effect.gen(function* () {
        yield* writeCliConfig(
          ['project_id = "test-project"', "[api]", 'port = "env(ROOT_API_PORT)"', ""].join("\n"),
        );
        yield* writeProjectFile(".env.development", "ROOT_API_PORT=5544\n");
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("root api env logs failed");
        }

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        expect(envs).toContain("SUPABASE_INTERNAL_HOST_PORT=5544");
      }).pipe(
        (body) => withEnvVar("SUPABASE_ENV", "development", body),
        (body) => withConfigEnv({ SUPABASE_ENV: "development" }, body),
      );
    },
  );

  it.live("publishes SUPABASE_API_PORT as the runtime's API port, ahead of config.toml", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
        return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      yield* writeCliConfig(
        ['project_id = "test-project"', "[api]", "port = 54321", ""].join("\n"),
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe({
        childSpawner: mockDockerLogSpawner([{ exitCode: 1, stderr: "api port env logs failed" }]),
      });
      yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      const dockerRun = deployMockState.runCalls.find(
        (call) => call.command === "docker" && call.args[0] === "create",
      );
      if (dockerRun === undefined) {
        throw new Error("expected docker create call");
      }
      expect(yield* extractDockerEnvEntries(dockerRun)).toContain(
        "SUPABASE_INTERNAL_HOST_PORT=5599",
      );
    }).pipe((body) => withEnvVar("SUPABASE_API_PORT", "5599", body));
  });

  it.live(
    "does not publish default jwks fallbacks when signing_keys_path is configured but empty",
    () => {
      deployMockState.runHandler = (command, args) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };

      const childSpawner = mockDockerLogSpawner([
        { exitCode: 1, stderr: "empty signing keys logs failed" },
      ]);

      return Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeCliConfig(
          [
            'project_id = "test-project"',
            "[auth]",
            'signing_keys_path = "./signing-keys.json"',
            "",
          ].join("\n"),
        );
        yield* writeProjectFile(path.join("supabase", "signing-keys.json"), "[]\n");
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("empty signing keys logs failed");
        }

        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(dockerRun).toBeDefined();
        if (dockerRun === undefined) {
          throw new Error("expected docker create call");
        }

        const envs = yield* extractDockerEnvEntries(dockerRun);
        const jwks = envs.find((entry) => entry.startsWith("SUPABASE_JWKS="));
        expect(jwks).toBeDefined();
        if (jwks === undefined) {
          throw new Error("missing SUPABASE_JWKS");
        }

        const parsed = yield* decodeJwks(jwks.slice("SUPABASE_JWKS=".length));
        expect(parsed.keys.some((key) => key.kid === "b81269f1-21d8-4f2e-b719-c2240a840d90")).toBe(
          false,
        );
        expect(parsed.keys.some((key) => key.kty === "oct")).toBe(false);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );

  it.live("fails with a config error when the signing key curve does not match its algorithm", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
      const signingKey = { ...privateKey.export({ format: "jwk" }), alg: "ES256" };
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[auth]",
          'signing_keys_path = "./signing-keys.json"',
          "",
        ].join("\n"),
      );
      yield* writeProjectFile(
        path.join("supabase", "signing-keys.json"),
        `${JSON.stringify([signingKey])}\n`,
      );
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("curve P-384 does not match algorithm ES256");
      }
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("fails when the explicit env file is missing", () => {
    return Effect.gen(function* () {
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

      const { layer } = setupServe();
      const error = yield* functionsServe(
        baseFlags({
          envFile: Option.some(".env"),
        }),
      ).pipe(Effect.provide(layer), Effect.flip);

      expect(unwrapNativeFailure(error)).toBeInstanceOf(ServeEnvError);
      expect(error.message).toContain(".env");
      expect(error.message).toContain("no such file or directory");
      expect(normalizeCliError(error).code).toBe("ServeEnvError");
      expect(classifyCliErrorActionability(error).error_fingerprint).toBe(
        "tag:ServeEnvError:not_found",
      );
      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(0);
    });
  });

  it.live("surfaces the real filesystem error when the functions path is not a directory", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", "functions"),
            "not a directory\n",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }).pipe(Effect.provide(BunServices.layer), Effect.orDie);
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(
        [
          'project_id = "test-project"',
          "[functions.hello]",
          'entrypoint = "./functions/hello/index.ts"',
          "",
        ].join("\n"),
      );

      const { layer, out } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("ENOTDIR");
        expect(error.message).toContain(path.join("supabase", "functions"));
        expect(error.message).not.toContain("An error occurred in Effect.tryPromise");
      }
      expect(out.stderrText).toContain("Setting up Edge Functions runtime...\n");
      expect(deployMockState.runCalls.map((call) => call.args.slice(0, 2))).toEqual([
        ["container", "inspect"],
        ["container", "rm"],
      ]);
      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(0);
      expect(deployMockState.networkCalls).toHaveLength(0);
      expect(deployMockState.volumeCalls).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live("preserves the primary error when artifact cleanup also fails", () => {
    deployMockState.runHandler = (command, args) => {
      if (command !== "docker") {
        throw new Error(`unexpected process: ${command}`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "container" && args[1] === "rm") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected docker args: ${args.join(" ")}`);
    };

    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      yield* writeProjectFile(
        path.join("supabase", "functions", ".env"),
        ['FOO.BAR="line-1\nline-2"', ""].join("\n"),
      );
      yield* writeProjectFile(path.join("supabase", ".temp", "start-secrets"), "not a directory\n");

      const { layer, out } = setupServe();
      const exit = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        throw new Error("expected functions serve to fail");
      }
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("invalid multiline environment variable name");
        expect(error.message).toContain("FOO.BAR");
        expect(error.message).not.toContain("ENOTDIR");
        expect(error.message).not.toContain("An error occurred in Effect.tryPromise");
      }
      expect(out.messages).toContainEqual({
        type: "warn",
        message: expect.stringContaining("Failed to clean up Edge Runtime artifacts: ENOTDIR"),
      });
      expect(out.messages).toContainEqual({
        type: "warn",
        message: expect.stringContaining(path.join("supabase", ".temp", "start-secrets")),
      });
      expect(out.messages).not.toContainEqual({
        type: "warn",
        message: expect.stringContaining("An error occurred in Effect.tryPromise"),
      });
      expect(deployMockState.runCalls.filter((call) => call.args[0] === "create")).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  describe("Config.Validate / dotenv / env-override parity (CLI-1963)", () => {
    it.live(
      "fails before any Docker work when config.toml has an explicit empty project_id",
      () => {
        return Effect.gen(function* () {
          yield* writeCliConfig('project_id = ""\n');
          yield* writeFunctionFile(
            "hello",
            "index.ts",
            'Deno.serve(() => new Response("hello"))\n',
          );

          const { layer } = setupServe();
          const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(Error);
          if (error instanceof Error) {
            expect(error.message).toBe("Missing required field in config: project_id");
          }
          expect(deployMockState.runCalls).toHaveLength(0);
          expect(deployMockState.networkCalls).toHaveLength(0);
          expect(deployMockState.volumeCalls).toHaveLength(0);
        });
      },
    );

    it.live(
      "fails before any Docker work on an unrelated Config.Validate branch (unsupported Postgres major version)",
      () => {
        return Effect.gen(function* () {
          yield* writeCliConfig(
            ['project_id = "test-project"', "", "[db]", "major_version = 12", ""].join("\n"),
          );
          yield* writeFunctionFile(
            "hello",
            "index.ts",
            'Deno.serve(() => new Response("hello"))\n',
          );

          const { layer } = setupServe();
          const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(error).toBeInstanceOf(Error);
          if (error instanceof Error) {
            expect(error.message).toBe(
              "Postgres version 12.x is unsupported. To use the CLI, either start a new project or follow project migration steps here: https://supabase.com/docs/guides/database#migrating-between-projects.",
            );
          }
          expect(deployMockState.runCalls).toHaveLength(0);
          expect(deployMockState.networkCalls).toHaveLength(0);
          expect(deployMockState.volumeCalls).toHaveLength(0);
        });
      },
    );

    it.live(
      "resolves the deno v1 edge-runtime image tag when SUPABASE_EDGE_RUNTIME_DENO_VERSION=1 overrides an unset config value",
      () => {
        deployMockState.runHandler = (command, args) => {
          if (command !== "docker") {
            throw new Error(`unexpected process: ${command}`);
          }
          if (args[0] === "container" && args[1] === "inspect") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "container" && args[1] === "rm") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
            return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
          }
          if (args[0] === "exec") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected docker args: ${args.join(" ")}`);
        };
        const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

        return Effect.gen(function* () {
          yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
          yield* writeFunctionFile(
            "hello",
            "index.ts",
            'Deno.serve(() => new Response("hello"))\n',
          );
          yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

          const { layer } = setupServe({ childSpawner });
          yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          const dockerRun = deployMockState.runCalls.find(
            (call) => call.command === "docker" && call.args[0] === "create",
          );
          expect(dockerRun).toBeDefined();
          if (dockerRun === undefined) {
            throw new Error("expected docker create call");
          }
          expect(dockerRun.args).toContain("public.ecr.aws/supabase/edge-runtime:v1.68.4");
        }).pipe((body) => withEnvVar("SUPABASE_EDGE_RUNTIME_DENO_VERSION", "1", body));
      },
    );

    /* A db running on `stack-network`; stdout only when piped, as the real `runChildProcess` does. */
    const runningStackInspect = (args: ReadonlyArray<string>, options: unknown) => {
      const piped =
        typeof options === "object" &&
        options !== null &&
        "stdout" in options &&
        options.stdout === "pipe";
      const inspect = [
        {
          State: { Running: true, Status: "running" },
          HostConfig: { NetworkMode: "stack-network" },
          NetworkSettings: { Networks: { "stack-network": { NetworkID: "stack-network-id" } } },
        },
      ];
      const stdout = piped && args[2] === "supabase_db_test-project" ? JSON.stringify(inspect) : "";
      return { exitCode: 0, stdout, stderr: "" };
    };

    it.live(
      "uses SUPABASE_NETWORK_ID as the docker network when no --network-id flag is passed",
      () => {
        deployMockState.runHandler = (command, args, options) => {
          if (command !== "docker") {
            throw new Error(`unexpected process: ${command}`);
          }
          if (args[0] === "container" && args[1] === "inspect") {
            return runningStackInspect(args, options);
          }
          if (args[0] === "container" && args[1] === "rm") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
            return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
          }
          if (args[0] === "exec") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected docker args: ${args.join(" ")}`);
        };
        const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

        return Effect.gen(function* () {
          yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
          yield* writeFunctionFile(
            "hello",
            "index.ts",
            'Deno.serve(() => new Response("hello"))\n',
          );
          yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

          const { layer } = setupServe({ childSpawner });
          yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

          expect(deployMockState.networkCalls).toEqual([
            { networkMode: "env-network", projectId: "test-project" },
          ]);
          const dockerRun = deployMockState.runCalls.find(
            (call) => call.command === "docker" && call.args[0] === "create",
          );
          expect(extractFlagValues(dockerRun?.args ?? [], "--network")).toEqual(["env-network"]);
        }).pipe((body) => withConfigEnv({ SUPABASE_NETWORK_ID: "env-network" }, body));
      },
    );

    it.live("prefers an explicit --network-id flag over SUPABASE_NETWORK_ID", () => {
      deployMockState.runHandler = (command, args, options) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return runningStackInspect(args, options);
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };
      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

      return Effect.gen(function* () {
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner, networkId: Option.some("flag-network") });
        yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(deployMockState.networkCalls).toEqual([
          { networkMode: "flag-network", projectId: "test-project" },
        ]);
        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(extractFlagValues(dockerRun?.args ?? [], "--network")).toEqual(["flag-network"]);
      }).pipe((body) => withConfigEnv({ SUPABASE_NETWORK_ID: "env-network" }, body));
    });

    it.live("keeps the edge runtime on the network the running stack was started on", () => {
      deployMockState.runHandler = (command, args, options) => {
        if (command !== "docker") {
          throw new Error(`unexpected process: ${command}`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return runningStackInspect(args, options);
        }
        if (args[0] === "container" && args[1] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create" || args[0] === "cp" || args[0] === "start") {
          return { exitCode: 0, stdout: "edge-runtime-id\n", stderr: "" };
        }
        if (args[0] === "exec") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected docker args: ${args.join(" ")}`);
      };
      const childSpawner = mockDockerLogSpawner([{ exitCode: 1, stderr: "serve logs failed" }]);

      return Effect.gen(function* () {
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        yield* writeFunctionFile("hello", "deno.json", '{"imports":{}}\n');

        const { layer } = setupServe({ childSpawner });
        const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

        expect(error.message).toContain("serve logs failed");

        expect(deployMockState.networkCalls).toEqual([
          { networkMode: "stack-network", projectId: "test-project" },
        ]);
        const dockerRun = deployMockState.runCalls.find(
          (call) => call.command === "docker" && call.args[0] === "create",
        );
        expect(extractFlagValues(dockerRun?.args ?? [], "--network")).toEqual(["stack-network"]);
      }).pipe((body) => withConfigEnv({ SUPABASE_NETWORK_ID: "" }, body));
    });
  });

  it.live("surfaces the real filesystem error when the fallback env file is unreadable", () => {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
      yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
      // A directory at the fallback path makes the read fail with a non-ENOENT error (EISDIR).
      yield* fs.makeDirectory(path.join(tempRoot.current, "supabase", "functions", ".env"), {
        recursive: true,
      });

      const { layer } = setupServe();
      const error = yield* functionsServe(baseFlags()).pipe(Effect.provide(layer), Effect.flip);

      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("EISDIR");
        expect(error.message).not.toContain("An error occurred in Effect.tryPromise");
      }
      expect(
        deployMockState.runCalls.filter(
          (call) => call.command === "docker" && call.args[0] === "create",
        ),
      ).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer));
  });

  it.live.skipIf(isRoot)(
    "surfaces the real filesystem error when the env staging dir cannot be created",
    () => {
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeCliConfig(['project_id = "test-project"', ""].join("\n"));
        yield* writeFunctionFile("hello", "index.ts", 'Deno.serve(() => new Response("hello"))\n');
        // A read-only parent makes the per-container staging-dir mkdir fail with EACCES.
        const stagingRoot = path.join(tempRoot.current, "supabase", ".temp", "start-secrets");
        yield* fs.makeDirectory(stagingRoot, { recursive: true });
        yield* fs.chmod(stagingRoot, 0o555);

        const { layer } = setupServe();
        const error = yield* functionsServe(baseFlags()).pipe(
          Effect.provide(layer),
          Effect.flip,
          Effect.ensuring(fs.chmod(stagingRoot, 0o755).pipe(Effect.orDie)),
        );

        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("EACCES");
          expect(error.message).not.toContain("An error occurred in Effect.tryPromise");
        }
        expect(
          deployMockState.runCalls.filter(
            (call) => call.command === "docker" && call.args[0] === "create",
          ),
        ).toHaveLength(0);
      }).pipe(Effect.provide(BunServices.layer));
    },
  );
});
