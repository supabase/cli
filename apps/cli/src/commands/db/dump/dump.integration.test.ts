import process from "node:process";
import { BunCrypto, BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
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
  Redacted,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vitest";

const fixtureNet = vi.hoisted(() => ({ directHostReachable: false }));

vi.mock("node:net", (importOriginal) =>
  Promise.all([
    import("../../../../tests/helpers/refuse-invalid-db-hosts.ts"),
    importOriginal<typeof import("node:net")>(),
  ]).then(([helper, net]) => helper.refuseInvalidDbHosts(net, fixtureNet)),
);

const reachableDirectHost = withReachableDirectHost(fixtureNet);

import { describeDbTargetSelection } from "../../../../tests/helpers/db-target-selection.ts";
import { branchListApi } from "../../../../tests/helpers/remote-selection.ts";
import {
  mockAnalytics,
  mockOutput,
  mockProcessControl,
  mockTty,
  processEnvLayer,
} from "../../../../tests/helpers/mocks.ts";
import { unusedGateway } from "../../../../tests/helpers/unused-stack.ts";
import { withReachableDirectHost } from "../../../../tests/helpers/refuse-invalid-db-hosts.ts";
import {
  assertBlockDrift,
  assertPermissionDrift,
} from "../../../../tests/helpers/permission-drift.ts";
import {
  asRecordedRequests,
  realDbConfigResolver,
  realLinkedProjectCache,
  recordingProjectHttpClient,
  serveLinkedDatabase,
  stubManagementApi,
  type StubbedRequest,
} from "../../../../tests/helpers/permission-real-layers.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEnvVar,
} from "../../../../tests/helpers/command-mocks.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { DnsResolverFlag, NetworkIdFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import {
  InvalidProjectRefError,
  ProjectRefNotLinkedError,
} from "../../../config/project-ref.errors.ts";
import {
  INVALID_PROJECT_REF_MESSAGE,
  ProjectRefResolver,
  PROJECT_NOT_LINKED_MESSAGE,
  PROJECT_REF_PATTERN,
} from "../../../config/project-ref.service.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import type {
  DbConnectionInput,
  ResolvedDbConnection,
} from "../../../command-internal/db-config.types.ts";
import {
  DbConnection,
  type DbSession,
  type PgConnInput,
} from "../../../command-internal/db-connection.service.ts";
import { DbConfigConnectTempRoleError } from "../../../command-internal/db-config.errors.ts";
import { DockerRunError } from "../../../command-internal/docker-run.errors.ts";
import { rootCaBundle } from "../../../command-internal/supabase-tls.ts";
import { SUGGEST_CA_VERIFICATION } from "../../../command-internal/connect-errors.ts";
import { dockerRunLayer } from "../../../command-internal/docker-run.layer.ts";
import { DockerRun, type DockerRunOpts } from "../../../command-internal/docker-run.service.ts";
import { BundledPostgresClient } from "../../../command-internal/bundled-postgres-client.ts";
import type { RunPostgresClientOptions } from "../../../command-internal/bundled-postgres-client.ts";
import type { DatabaseInstance, ServiceCreation, Stack, StackError } from "@supabase/stack/effect";
import type { InitializationCommand, PostgresCommand } from "@supabase/stack/commands";
import type { InitializationCommandOptions, PostgresCommandOptions } from "@supabase/stack/effect";
import type { DbDumpFlags } from "./dump.command.ts";
import { dbDump as handler } from "./dump.handler.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import { selection } from "../../../../tests/helpers/pins.ts";

const LOCAL_CONN: PgConnInput = {
  host: "127.0.0.1",
  port: 54322,
  user: "postgres",
  password: "postgres",
  database: "postgres",
};
const REMOTE_CONN: PgConnInput = {
  host: "db.abcdefghijklmnopqrst.supabase.co",
  port: 5432,
  user: "postgres",
  password: "secret",
  database: "postgres",
};

const managedDumpStackApi = (runtime: "native" | "docker") => {
  const id = "m".repeat(64);
  const creation: Extract<ServiceCreation, { service: "database" }> = {
    service: "database",
    pin: selection.database,
    config: {
      databasePassword: Redacted.make("secret"),
      jwtSecret: Redacted.make("secret"),
      jwtExpiry: 3600,
    },
    endpoints: { sql: { port: 54322 } },
  };
  function runCommand<E, R>(
    command: PostgresCommand,
    options: PostgresCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
  function runCommand<E = never, R = never>(
    command: InitializationCommand,
    options?: InitializationCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
  function runCommand<E, R>(
    command: PostgresCommand | InitializationCommand,
    options?: PostgresCommandOptions<E, R> | InitializationCommandOptions<E, R>,
  ) {
    if ("type" in command) return Effect.die("initializer is unused");
    if (options?.stdout === undefined) return Effect.die("Postgres command requires a stdout sink");
    const stdout = options.stdout;
    return Effect.gen(function* () {
      yield* stdout(new TextEncoder().encode('CREATE TABLE "public" (id integer);\n'));
      return { jobId: "job", exitCode: 0 };
    });
  }
  const database: DatabaseInstance = {
    id,
    service: "database",
    start: Effect.void,
    ready: Effect.void,
    stop: Effect.void,
    restart: () => Effect.void,
    destroy: Effect.void,
    prepare: Effect.void,
    status: Effect.succeed({
      id,
      endpoints: [{ name: "sql", protocol: "tcp", host: "127.0.0.1", port: 54322 }],
      config: creation,
      lifecycle: "running",
      health: "healthy",
      error: undefined,
      exit: undefined,
      currentOperation: undefined,
      wakeEnabled: true,
    }),
    followStatus: Stream.empty,
    readLogs: () => Stream.empty,
    credentials: () =>
      Effect.succeed({ databaseUrl: "postgresql://postgres:secret@127.0.0.1:54322/postgres" }),
    saveSnapshot: () => Effect.die("unused"),
    restoreSnapshot: () => Effect.die("unused"),
    resetData: Effect.die("unused"),
  };
  const stack = {
    id,
    services: {
      create: () => Effect.die("unused"),
      get: () => Effect.succeed(database),
      list: Effect.succeed([database]),
    },
    apiTls: { get: Effect.undefined },
    credentials: { get: Effect.die("unused") },
    composition: {
      plan: () => Effect.succeed([]),
      describe: Effect.succeed({
        members: [{ id, activation: "eager" as const }],
        dependencies: [],
      }),
      supabase: () => Effect.succeed([database]),
      configure: () => Effect.void,
      start: Effect.succeed([]),
      stop: Effect.succeed([]),
      restart: Effect.succeed([]),
    },
    startupEndpointChanges: Effect.succeed([]),
    stop: Effect.void,
    destroy: Effect.void,
    gateway: unusedGateway,
    commands: { run: runCommand },
  } satisfies Stack;
  return Layer.succeed(StackApi, {
    create: () => Effect.succeed(stack),
    open: () => Effect.succeed(stack),
    discover: () => Effect.die("unused"),
    find: () =>
      Effect.succeed(
        Option.some({
          definition: {
            id,
            identity: { projectRoot: "/work/project", branchContext: "main", stackName: "default" },
            runtime,
            instances: [],
            composition: { members: [{ id, activation: "eager" as const }], dependencies: [] },
            lifetime: "detached" as const,
          },
          host: undefined,
        }),
      ),
    findDeleted: () => Effect.die("unused"),
  });
};

const unusedStackApi = Layer.succeed(StackApi, {
  create: () => Effect.die("unused"),
  open: () => Effect.die("unused"),
  discover: () => Effect.die("unused"),
  find: () => Effect.die("unused"),
  findDeleted: () => Effect.die("unused"),
});

const connectedSession: DbSession = {
  exec: () => Effect.void,
  execBatch: () => Effect.void,
  query: () => Effect.succeed([]),
  extensionExists: () => Effect.succeed(false),
  copyToCsv: () => Effect.succeed(new Uint8Array()),
  queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "SELECT 1" }),
};

function mockResolver(opts: {
  conn?: PgConnInput;
  isLocal?: boolean;
  poolerFallback?: Option.Option<PgConnInput>;
  poolerFallbackFails?: boolean;
  resolveFails?: boolean;
  ref?: string;
}) {
  const calls: DbConnectionInput[] = [];
  const fallbackCalls: DbConnectionInput[] = [];
  const layer = Layer.succeed(DbConfigResolver, {
    resolveConnection: (input: DbConnectionInput) => {
      calls.push(input);
      // Simulates connection resolution failing (IPv6 probe/pooler/temp login-role)
      // after the ref is already resolved.
      if (opts.resolveFails === true) {
        return Effect.fail(
          new DbConfigConnectTempRoleError({ message: "failed to create temp role" }),
        );
      }
      return Effect.succeed({
        conn: opts.conn ?? LOCAL_CONN,
        isLocal: opts.isLocal ?? true,
        ref: input.target.kind === "linked" ? Option.some(input.target.ref) : Option.none(),
        target: input.target,
      } satisfies ResolvedDbConnection);
    },
    resolvePoolerFallback: (input) => {
      fallbackCalls.push(input);
      return opts.poolerFallbackFails === true
        ? Effect.fail(new DbConfigConnectTempRoleError({ message: "failed to create temp role" }))
        : Effect.succeed(opts.poolerFallback ?? Option.none());
    },
  });
  return {
    layer,
    get calls() {
      return calls;
    },
    get fallbackCalls() {
      return fallbackCalls;
    },
  };
}

/**
 * Mocks `ProjectRefResolver`'s `resolveRef`: an explicit `--remote=<ref>` wins, a malformed
 * value fails with `InvalidProjectRefError`, and `opts.projectId` stands in for the project id
 * consulted before falling back to `opts.ref`.
 */
function mockProjectRefResolver(opts: {
  projectId: Option.Option<string>;
  ref?: string;
  linkedFails?: boolean;
}) {
  const validate = (ref: string, source: "flag" | "env") =>
    PROJECT_REF_PATTERN.test(ref)
      ? Effect.succeed({ ref, source, matchesLinkedRef: false })
      : Effect.fail(new InvalidProjectRefError({ ref, message: INVALID_PROJECT_REF_MESSAGE }));
  const layer = Layer.succeed(ProjectRefResolver, {
    resolve: () => Effect.succeed(opts.ref ?? VALID_REF),
    resolveForLink: () => Effect.succeed(opts.ref ?? VALID_REF),
    resolveRef: (flagValue: Option.Option<string>) => {
      if (Option.isSome(flagValue) && flagValue.value.length > 0) {
        return validate(flagValue.value, "flag");
      }
      if (Option.isSome(opts.projectId)) {
        return validate(opts.projectId.value, "env");
      }
      return opts.linkedFails === true
        ? Effect.fail(new ProjectRefNotLinkedError({ message: PROJECT_NOT_LINKED_MESSAGE }))
        : Effect.succeed({
            ref: opts.ref ?? VALID_REF,
            source: "file" as const,
            matchesLinkedRef: true,
          });
    },
    resolveOptional: () => Effect.succeed(Option.some(opts.ref ?? VALID_REF)),
    promptProjectRef: () => Effect.succeed(opts.ref ?? VALID_REF),
  });
  return { layer };
}

interface DockerResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

function mockDockerRun(opts: {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  runFails?: boolean;
  // A queue of results for the pooler-fallback retry.
  // Falls back to the single exitCode/stdout/stderr result when exhausted.
  results?: ReadonlyArray<DockerResult>;
}) {
  const allOpts: DockerRunOpts[] = [];
  const queue = [...(opts.results ?? [])];
  const layer = Layer.succeed(DockerRun, {
    run: () => Effect.succeed(0),
    runCapture: (runOpts) => {
      allOpts.push(runOpts);
      if (opts.runFails === true) {
        return Effect.fail(
          new DockerRunError({
            message: "failed to run docker: not found",
            reason: "spawn",
            daemonDown: false,
          }),
        );
      }
      const next = queue.shift();
      const r = next ?? { exitCode: opts.exitCode, stdout: opts.stdout, stderr: opts.stderr };
      return Effect.succeed({
        exitCode: r.exitCode ?? 0,
        stdout: new TextEncoder().encode(r.stdout ?? ""),
        stderr: r.stderr ?? "",
      });
    },
    // db dump now streams stdout: deliver the configured bytes to `onStdout`,
    // then report the exit code + stderr.
    runStream: (runOpts, streamOpts) =>
      Effect.gen(function* () {
        allOpts.push(runOpts);
        const next = queue.shift();
        const r = next ?? { exitCode: opts.exitCode, stdout: opts.stdout, stderr: opts.stderr };
        const bytes = new TextEncoder().encode(r.stdout ?? "");
        if (bytes.length > 0) yield* streamOpts.onStdout(bytes);
        if (opts.runFails === true) {
          return yield* new DockerRunError({
            message: "failed to run docker: not found",
            reason: "spawn",
            daemonDown: false,
          });
        }
        return { exitCode: r.exitCode ?? 0, stderr: r.stderr ?? "" };
      }),
  });
  return {
    layer,
    get allOpts() {
      return allOpts;
    },
    get lastOpts() {
      return allOpts[allOpts.length - 1];
    },
  };
}

function mockBundledPostgresClient(opts: {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  runFails?: boolean;
  results?: ReadonlyArray<DockerResult>;
  onRun?: (run: RunPostgresClientOptions<unknown>) => Effect.Effect<void>;
}) {
  const allOpts: Array<RunPostgresClientOptions<unknown>> = [];
  const queue = [...(opts.results ?? [])];
  const layer = Layer.succeed(BundledPostgresClient, {
    run: (runOpts) =>
      Effect.gen(function* () {
        allOpts.push(runOpts);
        if (opts.onRun !== undefined) yield* opts.onRun(runOpts);
        const next = queue.shift();
        const r = next ?? { exitCode: opts.exitCode, stdout: opts.stdout, stderr: opts.stderr };
        const bytes = new TextEncoder().encode(r.stdout ?? "");
        if (bytes.length > 0) yield* runOpts.onStdout(bytes);
        if (opts.runFails === true) {
          return yield* new DockerRunError({
            message: "failed to run docker: not found",
            reason: "spawn",
            daemonDown: false,
          });
        }
        return { exitCode: r.exitCode ?? 0, stderr: r.stderr ?? "" };
      }),
  });
  return {
    layer,
    get allOpts() {
      return allOpts;
    },
    get lastOpts() {
      return allOpts[allOpts.length - 1];
    },
  };
}

const runtimeInfoLayer = (platform: NodeJS.Platform, arch?: NodeJS.Architecture) =>
  Layer.succeed(RuntimeInfo, {
    cwd: "/work/project",
    platform,
    arch: arch ?? (platform === "darwin" ? "arm64" : "x64"),
    homeDir: "/home/user",
    execPath: "/usr/bin/supabase",
    pid: 1234,
  });

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  conn?: PgConnInput;
  isLocal?: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  runFails?: boolean;
  results?: ReadonlyArray<DockerResult>;
  onRun?: (run: RunPostgresClientOptions<unknown>) => Effect.Effect<void>;
  poolerFallback?: Option.Option<PgConnInput>;
  poolerFallbackFails?: boolean;
  networkId?: string;
  workdir?: string;
  projectId?: Option.Option<string>;
  resolveFails?: boolean;
  ref?: string;
  linkedFails?: boolean;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  stdoutIsPipe?: boolean;
  env?: Readonly<Record<string, string>>;
  dockerInstalled?: boolean;
  /** Runs the real resolver and linked-project cache, with `workdir` a real directory. */
  realLayers?: boolean;
  yes?: boolean;
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();
  const resolver = mockResolver({
    conn: opts.conn,
    isLocal: opts.isLocal,
    poolerFallback: opts.poolerFallback,
    poolerFallbackFails: opts.poolerFallbackFails,
    resolveFails: opts.resolveFails,
    ref: opts.ref,
  });
  const projectRef = mockProjectRefResolver({
    projectId: opts.projectId ?? Option.none(),
    ref: opts.ref,
    linkedFails: opts.linkedFails,
  });
  const docker = mockDockerRun(opts);
  const bundled = mockBundledPostgresClient(opts);
  const projectHttp = recordingProjectHttpClient(VALID_REF);
  const workdir = opts.workdir ?? "/work/project";
  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    out.layer,
    opts.realLayers === true
      ? realDbConfigResolver({
          workdir,
          dbConnection: Layer.succeed(DbConnection, {
            connect: () => Effect.succeed(connectedSession),
          }),
          env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        })
      : resolver.layer,
    projectRef.layer,
    docker.layer,
    bundled.layer,
    unusedStackApi,
    mockCommandSettings({
      workdir,
      projectId: opts.projectId ?? Option.none(),
      ...(opts.realLayers === true ? { projectHost: "invalid" } : {}),
    }),
    telemetry.layer,
    commandExecutorLayer,
    commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(BunCrypto.layerSecureRandom)),
    mockAnalytics().layer,
    mockProcessControl().layer,
    opts.realLayers === true
      ? realLinkedProjectCache({
          httpClient: projectHttp.layer,
          cliSettings: mockCommandSettings({ workdir }),
        })
      : cache.layer,
    runtimeInfoLayer(opts.platform ?? "linux", opts.arch),
    mockTty({ stdoutIsPipe: opts.stdoutIsPipe }),
    processEnvLayer(
      opts.realLayers === true
        ? { SUPABASE_ACCESS_TOKEN: VALID_TOKEN, ...opts.env }
        : (opts.env ?? {}),
    ),
    Layer.succeed(
      NetworkIdFlag,
      opts.networkId === undefined ? Option.none() : Option.some(opts.networkId),
    ),
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "none" }),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(CliArgs, { args: [] }),
    Layer.succeed(DnsResolverFlag, "native"),
    BunServices.layer,
  );
  return { layer, out, telemetry, resolver, docker, bundled, cache, projectHttp };
}

const dbDump = (flags: DbDumpFlags) =>
  CommandExecutor.use((executor) =>
    executor.run({ owner: "executor", handler }, flags, Layer.empty),
  );

const REMOTE_LINKED: DbDumpFlags["remote"] = Option.some({ _tag: "Linked" });

const flags = (over: Partial<DbDumpFlags> = {}): DbDumpFlags => ({
  dryRun: over.dryRun ?? false,
  dataOnly: over.dataOnly ?? Option.none(),
  useCopy: over.useCopy ?? false,
  exclude: over.exclude ?? [],
  roleOnly: over.roleOnly ?? Option.none(),
  keepComments: over.keepComments ?? Option.none(),
  file: over.file ?? Option.none(),
  dbUrl: over.dbUrl ?? Option.none(),
  remote: over.remote ?? Option.none(),
  linked: over.linked ?? false,
  local: over.local ?? false,
  projectRef: over.projectRef ?? Option.none(),
  password: over.password ?? Option.none(),
  schema: over.schema ?? [],
});

const readUtf8 = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bytes = yield* fs.readFile(file);
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  });

const failMessage = (exit: Exit.Exit<unknown, { readonly message: string }>): string | undefined =>
  Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error.message : undefined;

const failSuggestion = (
  exit: Exit.Exit<unknown, { readonly message: string; readonly suggestion?: string }>,
): string | undefined =>
  Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error.suggestion : undefined;

describe("db dump integration", () => {
  const tmp = useTempWorkdir();

  it.effect("errors when --use-copy is used without --data-only", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ useCopy: true })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(`required flag(s) "data-only" not set`);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "allows --use-copy with an explicit --data-only=false (the required check is presence)",
    () => {
      const { layer } = setup({ isLocal: true, stdout: "SELECT 1;\n" });
      return Effect.gen(function* () {
        const exit = yield* dbDump(flags({ useCopy: true, dataOnly: Option.some(false) })).pipe(
          Effect.exit,
        );
        expect(Exit.isSuccess(exit)).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("errors when --exclude is used without --data-only", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ exclude: ["public.users"] })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(`required flag(s) "data-only" not set`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects combining --data-only and --role-only", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(
        flags({ dataOnly: Option.some(true), roleOnly: Option.some(true) }),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(
        "if any flags in the group [role-only data-only] are set none of the others can be; [data-only role-only] were all set",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects combining --keep-comments and --data-only", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(
        flags({ keepComments: Option.some(true), dataOnly: Option.some(true) }),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(
        "if any flags in the group [keep-comments data-only] are set none of the others can be; [data-only keep-comments] were all set",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects combining --schema and --role-only", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ schema: ["public"], roleOnly: Option.some(true) })).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(
        "if any flags in the group [schema role-only] are set none of the others can be; [role-only schema] were all set",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("hands --password to the resolver, which rejects it for a non-linked target", () => {
    const { layer, resolver } = setup();
    return Effect.gen(function* () {
      yield* dbDump(
        flags({
          remote: Option.some({ _tag: "DbUrl", url: "postgresql://x" } as const),
          password: Option.some("pw"),
          dryRun: true,
        }),
      );
      expect(resolver.calls[0]).toMatchObject({
        target: { kind: "db-url" },
        password: Option.some("pw"),
        hasPasswordFlag: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("hands dryRun to the resolver on a linked --dry-run --yes without erroring", () => {
    const { layer, resolver, out } = setup({
      projectId: Option.some("abcdefghijklmnopqrst"),
      yes: true,
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ remote: REMOTE_LINKED, dryRun: true }));
      expect(resolver.calls[0]!.dryRun).toBe(true);
      expect(out.stderrText).toContain("DRY RUN: *only* printing the pg_dump script to console.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects --data-only=false --role-only as a conflict", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* dbDump(
        flags({ dataOnly: Option.some(false), roleOnly: Option.some(true) }),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe(
        "if any flags in the group [role-only data-only] are set none of the others can be; [data-only role-only] were all set",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints the expanded pg_dump script on --dry-run without running a container", () => {
    const { layer, out, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ dryRun: true }));
      expect(out.stderrText).toContain("DRY RUN: *only* printing the pg_dump script to console.");
      expect(out.stderrText).toContain("Dumping schemas from local database...");
      expect(out.stdoutText).toContain('export PGHOST="127.0.0.1"');
      expect(docker.lastOpts).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints the post-run Dumped-schema message on --dry-run --file without writing", () => {
    const { layer, out, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filePath = path.join(tmp.current, "dry.sql");
      yield* dbDump(flags({ dryRun: true, file: Option.some(filePath) }));
      expect(out.stderrText).toContain("DRY RUN: *only* printing the pg_dump script to console.");
      expect(out.stderrText).toContain(`Dumped schema to`);
      expect(out.stderrText).toContain(filePath);
      expect(docker.lastOpts).toBeUndefined();
      expect(yield* fs.exists(filePath)).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats an explicit --file '' as stdout on --dry-run", () => {
    const { layer, out, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ dryRun: true, file: Option.some("") }));
      expect(out.stderrText).toContain("DRY RUN: *only* printing the pg_dump script to console.");
      expect(out.stderrText).not.toContain("Dumped schema to");
      expect(docker.lastOpts).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("validates the merged config before the --dry-run print", () => {
    const { layer, out } = setup({ isLocal: true, workdir: tmp.current });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "config.toml"),
        ["[remotes.staging]", 'project_id = "staging"', ""].join("\n"),
      );
      const exit = yield* dbDump(flags({ dryRun: true })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toContain(
        "Invalid config for remotes.staging.project_id. Must be like: abcdefghijklmnopqrst",
      );
      expect(out.stdoutText).toBe(""); // no script printed
    }).pipe(Effect.provide(layer));
  });

  it.effect("dumps schema from the local database to stdout", () => {
    const { layer, out, docker } = setup({ isLocal: true, stdout: "CREATE SCHEMA public;\n" });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(out.stderrText).toContain("Dumping schemas from local database...");
      expect(out.stdoutText).toBe("CREATE SCHEMA public;\n");
      expect(docker.lastOpts?.cmd).toEqual([
        "bash",
        "-c",
        expect.stringContaining("pg_dump"),
        "--",
      ]);
      expect(docker.lastOpts?.network).toEqual({ _tag: "host" });
      expect(docker.lastOpts?.securityOpt).toEqual([]);
      expect(docker.lastOpts?.env["EXCLUDED_SCHEMAS"]).toBeDefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("dumps only data with column inserts", () => {
    const { layer, out, docker } = setup({ isLocal: true, stdout: "INSERT INTO ...;\n" });
    return Effect.gen(function* () {
      yield* dbDump(flags({ dataOnly: Option.some(true) }));
      expect(out.stderrText).toContain("Dumping data from local database...");
      expect(docker.lastOpts?.env["EXTRA_FLAGS"]).toBe("--column-inserts --rows-per-insert 100000");
    }).pipe(Effect.provide(layer));
  });

  it.effect("dumps only data without column inserts when --use-copy is set", () => {
    const { layer, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ dataOnly: Option.some(true), useCopy: true }));
      expect(docker.lastOpts?.env["EXTRA_FLAGS"]).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("dumps only roles", () => {
    const { layer, out, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ roleOnly: Option.some(true) }));
      expect(out.stderrText).toContain("Dumping roles from local database...");
      expect(docker.lastOpts?.env["RESERVED_ROLES"]).toBeDefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("limits the dump to selected schemas", () => {
    const { layer, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ schema: ["public", "auth"] }));
      expect(docker.lastOpts?.env["EXTRA_FLAGS"]).toBe("--schema=public|auth");
    }).pipe(Effect.provide(layer));
  });

  it.effect("joins a multi-schema selection into EXTRA_FLAGS with pipes", () => {
    // The handler receives an already-split array (CSV-split at the flag level by
    // `parseSchemaFlags`) and the env builder pipe-joins it.
    const { layer, docker } = setup({ isLocal: true });
    return Effect.gen(function* () {
      yield* dbDump(flags({ schema: ["public", "auth"] }));
      expect(docker.lastOpts?.env["EXTRA_FLAGS"]).toBe("--schema=public|auth");
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves a relative --file against the workdir", () => {
    const { layer } = setup({
      isLocal: true,
      stdout: "CREATE SCHEMA public;\n",
      workdir: tmp.current,
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ file: Option.some("out.sql") }));
      const path = yield* Path.Path;
      expect(yield* readUtf8(path.join(tmp.current, "out.sql"))).toBe("CREATE SCHEMA public;\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors --network-id over host networking", () => {
    const { layer, docker } = setup({ isLocal: true, networkId: "custom_net" });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(docker.lastOpts?.network).toEqual({ _tag: "named", name: "custom_net" });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resolves the pg_dump network via SUPABASE_NETWORK_ID from supabase/.env when neither the flag nor the ambient env is set",
    () => {
      // A `SUPABASE_NETWORK_ID` sourced only from `supabase/.env` still overrides host
      // networking.
      const { layer, docker } = setup({ isLocal: true, workdir: tmp.current });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", ".env"),
          "SUPABASE_NETWORK_ID=dotenv-net\n",
        );
        yield* dbDump(flags());
        expect(docker.lastOpts?.network).toEqual({ _tag: "named", name: "dotenv-net" });
      }).pipe((body) => withEnvVar("SUPABASE_NETWORK_ID", undefined, body), Effect.provide(layer));
    },
  );

  it.effect("keeps an explicit local db-url on the bundled client path", () => {
    const { layer, bundled } = setup({
      conn: {
        host: "127.0.0.1",
        port: 54322,
        user: "custom",
        password: "secret",
        database: "custom",
      },
      isLocal: true,
      stdout: "",
    });
    return Effect.gen(function* () {
      yield* dbDump(
        flags({
          remote: Option.some({
            _tag: "DbUrl",
            url: "postgresql://custom:secret@127.0.0.1:54322/custom",
          }),
        }),
      );
      expect(bundled.lastOpts?.env).toMatchObject({
        PGHOST: "127.0.0.1",
        PGPORT: "54322",
        PGUSER: "custom",
        PGPASSWORD: "secret",
        PGDATABASE: "custom",
      });
    }).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));
  });

  it.effect("points a Windows tool container at the host for a loopback stack db-url", () => {
    const conn = {
      host: "127.0.0.1",
      port: 55432,
      user: "postgres",
      password: "postgres",
      database: "postgres",
    };
    const { layer, bundled } = setup({ conn, isLocal: false, platform: "win32", stdout: "" });
    return Effect.gen(function* () {
      yield* dbDump(
        flags({
          remote: Option.some({
            _tag: "DbUrl",
            url: "postgresql://postgres:postgres@127.0.0.1:55432/postgres",
          }),
        }),
      );
      expect(bundled.lastOpts?.runtime).toEqual({ kind: "container", engine: "docker" });
      expect(bundled.lastOpts?.network).toBe("host");
      expect(bundled.lastOpts?.env).toMatchObject({
        PGHOST: "host.docker.internal",
        PGPORT: "55432",
      });
    }).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));
  });

  it.effect(
    "points a named-network legacy tool container at the host for a loopback db-url",
    () => {
      const { layer, docker } = setup({
        conn: { ...LOCAL_CONN, port: 55432 },
        isLocal: false,
        networkId: "custom_net",
      });
      return Effect.gen(function* () {
        yield* dbDump(
          flags({
            remote: Option.some({
              _tag: "DbUrl",
              url: "postgresql://postgres:postgres@127.0.0.1:55432/postgres",
            }),
          }),
        );
        expect(docker.lastOpts?.network).toEqual({ _tag: "named", name: "custom_net" });
        expect(docker.lastOpts?.env).toMatchObject({
          PGHOST: "host.docker.internal",
          PGPORT: "55432",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  const writePem = (name: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(tmp.current, name);
      yield* fs.writeFileString(file, "-----BEGIN CERTIFICATE-----\n");
      return file;
    });

  it.effect("hands the linked project's TLS settings to the pg_dump container", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* writePem("root.crt");
      const cert = yield* writePem("client.crt");
      const key = yield* writePem("client.key");
      const { layer, docker } = setup({
        conn: {
          ...REMOTE_CONN,
          sslmode: "verify-full",
          sslrootcert: root,
          sslcert: path.relative(process.cwd(), cert),
          sslkey: key,
          connectTimeoutSeconds: 7,
        },
        isLocal: false,
      });
      yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.provide(layer));
      expect(docker.lastOpts?.env).toMatchObject({
        PGHOST: REMOTE_CONN.host,
        PGSSLMODE: "verify-full",
        PGSSLROOTCERT: "/run/supabase/tls/root.crt",
        PGSSLCERT: "/run/supabase/tls/client.crt",
        PGSSLKEY: "/tmp/supabase-client.key",
        PGCONNECT_TIMEOUT: "7",
      });
      expect(docker.lastOpts?.cmd[2]).toContain(
        "(umask 077 && cp /run/supabase/tls/client.key /tmp/supabase-client.key) || exit 1\n",
      );
      expect(docker.lastOpts?.binds).toEqual([
        `${root}:/run/supabase/tls/root.crt:ro`,
        `${cert}:/run/supabase/tls/client.crt:ro`,
        `${key}:/run/supabase/tls/client.key:ro`,
      ]);
      expect(docker.lastOpts?.securityOpt).toEqual(["label:disable"]);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("fails before pg_dump runs when a TLS file is missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const missing = path.join(tmp.current, "missing.crt");
      const { layer, docker } = setup({
        conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert: missing },
        isLocal: false,
      });
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(
        Effect.provide(layer),
        Effect.exit,
      );
      expect(failMessage(exit)).toContain(`failed to read sslrootcert ${missing}`);
      expect(docker.allOpts).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("uses the image CA bundle without a host root cert", () =>
    Effect.forEach(["system", undefined], (sslrootcert) => {
      const { layer, docker } = setup({
        conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert },
        isLocal: false,
      });
      return Effect.gen(function* () {
        yield* dbDump(flags({ remote: REMOTE_LINKED }));
        expect(docker.lastOpts?.env["PGSSLROOTCERT"]).toBe("/etc/ssl/certs/ca-certificates.crt");
        expect(docker.lastOpts?.binds).toEqual([]);
        expect(docker.lastOpts?.securityOpt).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("verifies a pinned Supabase project against the bundled CA in the container", () => {
    const { layer, docker } = setup({
      conn: { ...REMOTE_CONN, sslmode: "require", sslrootcertInline: rootCaBundle() },
      isLocal: false,
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ remote: REMOTE_LINKED }));
      expect(docker.lastOpts?.env).toMatchObject({
        PGSSLMODE: "verify-ca",
        PGSSLROOTCERT: "/tmp/supabase-root.crt",
        PGSSLROOTCERT_PEM: rootCaBundle(),
      });
      expect(docker.lastOpts?.cmd[2]).toContain(
        `printf '%s' "$PGSSLROOTCERT_PEM" > /tmp/supabase-root.crt || exit 1\n`,
      );
      expect(docker.lastOpts?.binds).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes the pinned CA and copies the client key in the same tool container", () =>
    Effect.gen(function* () {
      const cert = yield* writePem("client.crt");
      const key = yield* writePem("client.key");
      const { layer, docker } = setup({
        conn: {
          ...REMOTE_CONN,
          sslmode: "require",
          sslrootcertInline: rootCaBundle(),
          sslcert: cert,
          sslkey: key,
        },
        isLocal: false,
      });
      yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.provide(layer));
      expect(docker.lastOpts?.cmd[2]).toContain(
        `printf '%s' "$PGSSLROOTCERT_PEM" > /tmp/supabase-root.crt || exit 1\n`,
      );
      expect(docker.lastOpts?.cmd[2]).toContain(
        "(umask 077 && cp /run/supabase/tls/client.key /tmp/supabase-client.key) || exit 1\n",
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("verifies a pinned Supabase project against the bundled CA in a native pg_dump", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let rootCertDuringRun = "";
      const { layer, bundled } = setup({
        conn: { ...REMOTE_CONN, sslmode: "require", sslrootcertInline: rootCaBundle() },
        isLocal: false,
        platform: "darwin",
        stdout: "",
        onRun: (run) =>
          fs.readFileString(run.env["PGSSLROOTCERT"] ?? "").pipe(
            Effect.orDie,
            Effect.map((pem) => {
              rootCertDuringRun = pem;
            }),
          ),
      });
      yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(
        Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))),
      );
      expect(bundled.lastOpts?.runtime).toEqual({ kind: "native" });
      const env = bundled.lastOpts?.env ?? {};
      expect(env["PGSSLMODE"]).toBe("verify-ca");
      expect(env["PGSSLROOTCERT_PEM"]).toBeUndefined();
      expect(env["PGSSLROOTCERT"]).toMatch(/supabase-root-.*\.crt$/u);
      expect(rootCertDuringRun).toBe(rootCaBundle());
      expect(yield* fs.exists(env["PGSSLROOTCERT"] ?? "")).toBe(false);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("mounts the linked project's TLS files into a Windows tool container", () =>
    Effect.gen(function* () {
      const root = yield* writePem("root.crt");
      const { layer, bundled } = setup({
        conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert: root },
        isLocal: false,
        platform: "win32",
        stdout: "",
      });
      yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(
        Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))),
      );
      expect(bundled.lastOpts?.runtime).toEqual({ kind: "container", engine: "docker" });
      expect(bundled.lastOpts?.env).toMatchObject({
        PGSSLMODE: "verify-full",
        PGSSLROOTCERT: "/run/supabase/tls/root.crt",
      });
      expect(bundled.lastOpts?.mounts).toEqual([
        { source: root, target: "/run/supabase/tls/root.crt", readOnly: true },
      ]);
      expect(bundled.lastOpts?.securityOpt).toEqual(["label:disable"]);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("rejects a TLS file path that a Docker bind mount cannot carry", () => {
    const { layer, docker } = setup({
      conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert: "/certs/a:b/root.crt" },
      isLocal: false,
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(failMessage(exit)).toBe(
        "failed to read sslrootcert /certs/a:b/root.crt: a Docker bind mount cannot contain ':'",
      );
      expect(docker.allOpts).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  const withHostCaBundles = (present: ReadonlyArray<string>) =>
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        exists: (path: string) =>
          path.startsWith("/etc/") || path.startsWith("/home/user/")
            ? Effect.succeed(present.includes(path))
            : fs.exists(path),
      })),
    );

  it.effect("keeps host paths and falls back to the host's CA bundle for a native pg_dump", () =>
    Effect.forEach(
      [
        { sslrootcert: "/certs/root.crt", present: [], expected: "/certs/root.crt" },
        {
          sslrootcert: undefined,
          present: ["/etc/ssl/certs/ca-certificates.crt"],
          expected: "/etc/ssl/certs/ca-certificates.crt",
        },
        { sslrootcert: undefined, present: [], expected: undefined },
        {
          sslrootcert: undefined,
          present: ["/home/user/.postgresql/root.crt", "/etc/ssl/cert.pem"],
          expected: undefined,
        },
      ],
      ({ sslrootcert, present, expected }) => {
        const { layer, bundled } = setup({
          conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert },
          isLocal: false,
          platform: "darwin",
          stdout: "",
        });
        return Effect.gen(function* () {
          yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(
            Effect.provide(withHostCaBundles(present)),
          );
          expect(bundled.lastOpts?.runtime).toEqual({ kind: "native" });
          expect(bundled.lastOpts?.env["PGSSLROOTCERT"]).toBe(expected);
          expect(bundled.lastOpts?.mounts).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(layer, stackBackendLayer("stack"))));
      },
    ),
  );

  it.effect(
    "follows OpenSSL's trust store overrides for sslrootcert=system in a native pg_dump",
    () => {
      const cases: ReadonlyArray<{
        sslrootcert: string | undefined;
        env: Readonly<Record<string, string>>;
        major?: 15;
        expected: string;
      }> = [
        { sslrootcert: "system", env: {}, expected: "/etc/ssl/cert.pem" },
        { sslrootcert: "system", env: { SSL_CERT_FILE: "/certs/ca.pem" }, expected: "system" },
        { sslrootcert: "system", env: { SSL_CERT_DIR: "/certs" }, expected: "system" },
        {
          sslrootcert: "system",
          env: { SSL_CERT_FILE: "/certs/ca.pem", SSL_CERT_DIR: "/certs" },
          expected: "system",
        },
        {
          sslrootcert: "system",
          env: { SSL_CERT_FILE: "/certs/ca.pem" },
          major: 15,
          expected: "/certs/ca.pem",
        },
        {
          sslrootcert: "system",
          env: { SSL_CERT_DIR: "/certs" },
          major: 15,
          expected: "/etc/ssl/cert.pem",
        },
        {
          sslrootcert: undefined,
          env: { SSL_CERT_FILE: "/certs/ca.pem" },
          expected: "/etc/ssl/cert.pem",
        },
      ];
      return Effect.forEach(cases, ({ sslrootcert, env, major, expected }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          if (major !== undefined) {
            yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
            yield* fs.writeFileString(
              path.join(tmp.current, "supabase", "config.toml"),
              `[db]\nmajor_version = ${major}\n`,
            );
          }
          const { layer, bundled } = setup({
            conn: { ...REMOTE_CONN, sslmode: "verify-full", sslrootcert },
            isLocal: false,
            platform: "darwin",
            stdout: "",
            env,
            ...(major === undefined ? {} : { workdir: tmp.current }),
          });
          yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(
            Effect.provide(
              withHostCaBundles(["/etc/ssl/cert.pem"]).pipe(
                Layer.provideMerge(Layer.mergeAll(layer, stackBackendLayer("stack"))),
              ),
            ),
          );
          expect(bundled.lastOpts?.pin.upstreamVersion.startsWith(String(major ?? 17))).toBe(true);
          expect(bundled.lastOpts?.env).toMatchObject({
            PGSSLMODE: "verify-full",
            PGSSLROOTCERT: expected,
          });
        }).pipe(Effect.provide(BunServices.layer)),
      );
    },
  );

  it.effect("never hands TLS settings to a local pg_dump", () => {
    const { layer, docker } = setup({
      conn: { ...LOCAL_CONN, sslmode: "verify-full", sslrootcert: "/certs/root.crt" },
      isLocal: true,
    });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(docker.lastOpts?.env["PGSSLMODE"]).toBeUndefined();
      expect(docker.lastOpts?.env["PGSSLROOTCERT"]).toBeUndefined();
      expect(docker.lastOpts?.binds).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("caches the linked project even when connection resolution fails", () => {
    // The cache is refreshed unconditionally, so an IPv6/pooler/login-role failure
    // during resolution still refreshes it, because the ref was already resolved.
    const { layer, cache, resolver } = setup({
      projectId: Option.some("abcdefghijklmnopqrst"),
      resolveFails: true,
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(resolver.calls[0]?.target.kind).toBe("linked");
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "caches the flag ref, not the workdir's own config ref, when resolution fails (regression)",
    () => {
      // The flag wins over the project id even when the connection resolution fails first.
      const FLAG_REF = "flagflagflagflagflag";
      const { layer, cache } = setup({
        projectId: Option.some("abcdefghijklmnopqrst"),
        resolveFails: true,
      });
      return Effect.gen(function* () {
        const exit = yield* dbDump(
          flags({ remote: Option.some({ _tag: "Ref", ref: FLAG_REF } as const) }),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(cache.cached).toBe(true);
        expect(cache.cachedRef).toBe(FLAG_REF);
        expect(cache.cachedRef).not.toBe("abcdefghijklmnopqrst");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not cache when the linked ref is unknown and resolution fails", () => {
    // No project id or .temp/project-ref file, so target resolution fails "not linked"
    // before the connection is resolved; nothing is cached.
    const { layer, cache } = setup({ resolveFails: true, linkedFails: true });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(cache.cached).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  describeDbTargetSelection("db dump", {
    dbUrl: true,
    workdir: () => tmp.current,
    activeFlags: { "dry-run": true },
    attempt: ({ workdir, target }) => {
      const ctx = setup({ isLocal: true, workdir });
      const branchApi = branchListApi();
      return {
        layer: Layer.merge(ctx.layer, branchApi.layer),
        out: ctx.out,
        run: dbDump(flags({ dryRun: true, ...target })),
        target: () => ctx.resolver.calls[0]?.target,
        cachedRef: () => ctx.cache.cachedRef,
        branchLookups: () => branchApi.requests,
        apiRequests: () => branchApi.requests,
      };
    },
  });

  it.effect("writes the dump to --file and reports the absolute path on stderr", () => {
    const { layer, out } = setup({ isLocal: true, stdout: "CREATE SCHEMA public;\n" });
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const filePath = path.join(tmp.current, "out.sql");
      yield* dbDump(flags({ file: Option.some(filePath) }));
      expect(yield* readUtf8(filePath)).toBe("CREATE SCHEMA public;\n");
      expect(out.stderrText).toContain(`Dumped schema to`);
      expect(out.stderrText).toContain(filePath);
      // Nothing written to stdout in --file mode.
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with exit 1 when the container exits non-zero", () => {
    const { layer } = setup({ isLocal: true, exitCode: 1, stdout: "partial\n" });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags()).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe("error running container: exit 1");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["json", "stream-json"] as const)(
    "%s mode: reports a pg_dump failure on stderr and keeps stdout empty",
    (format) => {
      const { layer, out } = setup({ format, isLocal: true, exitCode: 1 });
      return Effect.gen(function* () {
        const exit = yield* dbDump(flags()).pipe(Effect.exit);
        expect(failMessage(exit)).toBe("error running container: exit 1");
        expect(out.stdoutText).toBe("");
        expect(out.failures).toEqual([]);
        expect(out.stderrText).toBe(
          "Dumping schemas from local database...\nerror running container: exit 1\n",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each(["json", "stream-json"] as const)(
    "%s mode: reports a container launch failure as a structured error",
    (format) => {
      const { layer, out } = setup({ format, isLocal: true, runFails: true });
      return Effect.gen(function* () {
        const exit = yield* dbDump(flags()).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(out.stdoutText).toBe("");
        expect(out.failures).toEqual([
          expect.objectContaining({
            code: "DockerRunError",
            message: "failed to run docker: not found",
          }),
        ]);
        expect(out.stderrText).toBe("Dumping schemas from local database...\n");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each(["json", "stream-json"] as const)(
    "%s mode: keeps stdout to the partial dump when the container fails mid-stream",
    (format) => {
      const { layer, out } = setup({ format, isLocal: true, runFails: true, stdout: "partial\n" });
      return Effect.gen(function* () {
        const exit = yield* dbDump(flags()).pipe(Effect.exit);
        expect(failMessage(exit)).toBe("failed to run docker: not found");
        expect(out.stdoutText).toBe("partial\n");
        expect(out.failures).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("json mode: reports a --file write failure as a structured error", () => {
    const { layer, out } = setup({
      format: "json",
      isLocal: true,
      workdir: tmp.current,
      stdout: "CREATE SCHEMA x;\n",
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writer = FileSystem.FileSystem.of({
        ...fs,
        open: (file, options) =>
          fs.open(file, options).pipe(
            Effect.map((handle) => ({
              ...handle,
              writeAll: () =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "writeAll",
                    description: "no space left on device",
                    pathOrDescriptor: file,
                  }),
                ),
            })),
          ),
      });
      const exit = yield* dbDump(flags({ file: Option.some("full.sql") })).pipe(
        Effect.provideService(FileSystem.FileSystem, writer),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(out.failures).toEqual([
        expect.objectContaining({
          code: "DbDumpOpenFileError",
          message: expect.stringContaining("no space left on device"),
        }),
      ]);
      expect(out.stderrText).toBe("Dumping schemas from local database...\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("json mode: reports an unwritable --file path as a structured error", () => {
    const { layer, out } = setup({ format: "json", isLocal: true, workdir: tmp.current });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ file: Option.some("missing-dir/out.sql") })).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(out.failures).toEqual([
        expect.objectContaining({
          code: "DbDumpOpenFileError",
          message: expect.stringContaining("failed to open dump file: "),
        }),
      ]);
      expect(out.stderrText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  const POOLER_CONN: PgConnInput = {
    host: "aws-0-us-east-1.pooler.supabase.com",
    port: 5432,
    user: "postgres.abcdefghijklmnopqrst",
    password: "temp",
    database: "postgres",
  };
  const IPV6_STDERR =
    'could not translate host name "db.abcdefghijklmnopqrst.supabase.co" to address: No address associated with hostname';

  it.effect("linked: retries through the IPv4 pooler on a container IPv6 failure", () => {
    const { layer, out, resolver, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.some(POOLER_CONN),
      results: [
        { exitCode: 1, stderr: IPV6_STDERR, stdout: "-- first attempt\n" },
        { exitCode: 0, stdout: "CREATE SCHEMA x;\n" },
      ],
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ remote: REMOTE_LINKED }));
      expect(docker.allOpts).toHaveLength(2);
      expect(resolver.fallbackCalls).toHaveLength(1);
      expect(resolver.fallbackCalls[0]?.target).toMatchObject({ kind: "linked", ref: VALID_REF });
      expect(docker.allOpts[1]?.env["PGHOST"]).toBe(POOLER_CONN.host);
      expect(out.stderrText).toContain("does not support IPv6");
      expect(out.stderrText).toContain("Retrying via the IPv4 connection pooler.");
      expect(out.stdoutText).toBe("-- first attempt\nCREATE SCHEMA x;\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: keeps the pooler's TLS settings on the IPv4 retry", () => {
    const { layer, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.some({ ...POOLER_CONN, sslmode: "verify-full" }),
      results: [
        { exitCode: 1, stderr: IPV6_STDERR },
        { exitCode: 0, stdout: "CREATE SCHEMA x;\n" },
      ],
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ remote: REMOTE_LINKED }));
      expect(docker.allOpts[1]?.env).toMatchObject({
        PGHOST: POOLER_CONN.host,
        PGSSLMODE: "verify-full",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: preserves the original dump error when the pooler fallback fails", () => {
    const { layer, resolver, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallbackFails: true,
      results: [{ exitCode: 1, stderr: IPV6_STDERR }],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe("error running container: exit 1");
      expect(resolver.fallbackCalls).toHaveLength(1); // attempted
      expect(docker.allOpts).toHaveLength(1); // no retry container ran
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: does not retry when the failure is not an IPv6 connectivity error", () => {
    const { layer, resolver, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.some(POOLER_CONN),
      results: [{ exitCode: 1, stderr: "permission denied for schema public" }],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe("error running container: exit 1");
      expect(docker.allOpts).toHaveLength(1);
      expect(resolver.fallbackCalls).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: keeps the original error when no pooler fallback is available", () => {
    const { layer, resolver, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.none(),
      results: [{ exitCode: 1, stderr: IPV6_STDERR }],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe("error running container: exit 1");
      expect(resolver.fallbackCalls).toHaveLength(1);
      expect(docker.allOpts).toHaveLength(1);
      expect(failSuggestion(exit)).toContain(
        "Your network does not support IPv6, which is required for direct connections",
      );
      expect(failSuggestion(exit)).toContain("IPv4 transaction pooler");
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: attaches the IPv6 suggestion when the pooler retry also fails", () => {
    const { layer, docker } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.some(POOLER_CONN),
      results: [
        { exitCode: 1, stderr: IPV6_STDERR },
        { exitCode: 1, stderr: IPV6_STDERR },
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failMessage(exit)).toBe("error running container: exit 1");
      expect(docker.allOpts).toHaveLength(2); // original + failed retry
      expect(failSuggestion(exit)).toContain("Your network does not support IPv6");
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: attaches the CA suggestion when pg_dump rejects the certificate", () => {
    const { layer } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      results: [{ exitCode: 1, stderr: "SSL error: certificate verify failed" }],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(failMessage(exit)).toBe("error running container: exit 1");
      expect(failSuggestion(exit)).toBe(SUGGEST_CA_VERIFICATION);
    }).pipe(Effect.provide(layer));
  });

  it.effect("linked: no IPv6 suggestion on a non-IPv6 container failure", () => {
    const { layer } = setup({
      conn: REMOTE_CONN,
      isLocal: false,
      poolerFallback: Option.some(POOLER_CONN),
      results: [{ exitCode: 1, stderr: "permission denied for schema public" }],
    });
    return Effect.gen(function* () {
      const exit = yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failSuggestion(exit)).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.live(
    "backpressures container dump output and releases the child and file on interrupt",
    () => {
      const { layer, out, telemetry } = setup({ workdir: tmp.current });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const filePath = (yield* Path.Path).join(tmp.current, "blocked.sql");
        const childStarted = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
        const writeBlocked = yield* Deferred.make<FileSystem.File>();
        const firstLine = "SELECT 1;\n";
        const reads: string[] = [];
        const writes: string[] = [];
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        const fixtureSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand" || command.command !== "docker") {
              return yield* Effect.die("expected a Docker command");
            }
            if (command.args[0] === "image" && command.args[1] === "inspect") {
              return yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", ""]));
            }
            if (command.args[0] !== "run") return yield* Effect.die("expected docker run");

            // Keep the child alive on its stdin pipe after it emits its finite fixture.
            const child = yield* spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  "-e",
                  'process.stdout.write("SELECT 1;\\nSELECT 2;\\nSELECT 3;\\n"); process.stdin.resume();',
                ],
                { stdin: "pipe" },
              ),
            );
            yield* Deferred.succeed(childStarted, child);
            return ChildProcessSpawner.makeHandle({
              ...child,
              // Count logical reads, independent of how the OS batches pipe bytes.
              stdout: child.stdout.pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.rechunk(1),
                Stream.take(3),
                Stream.map((line) => {
                  reads.push(line);
                  return encoder.encode(`${line}\n`);
                }),
              ),
            });
          }),
        );
        const writer = FileSystem.FileSystem.of({
          ...fs,
          open: (file, options) =>
            fs.open(file, options).pipe(
              Effect.map((handle) => ({
                ...handle,
                writeAll: (chunk) =>
                  Effect.suspend(() => {
                    writes.push(decoder.decode(chunk));
                    return writes.length === 1
                      ? handle.writeAll(chunk)
                      : Deferred.succeed(writeBlocked, handle).pipe(Effect.andThen(Effect.never));
                  }),
              })),
            ),
        });
        const docker = dockerRunLayer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner)),
          Layer.provide(mockProcessControl().layer),
        );
        const dump = yield* dbDump(flags({ file: Option.some("blocked.sql") })).pipe(
          Effect.provide(docker),
          Effect.provideService(FileSystem.FileSystem, writer),
          Effect.forkScoped,
        );
        const handle = yield* Effect.raceFirst(
          Deferred.await(writeBlocked),
          Fiber.join(dump).pipe(
            Effect.andThen(Effect.die("dump completed before its writer blocked")),
          ),
        );
        const child = yield* Deferred.await(childStarted);
        expect(yield* child.isRunning).toBe(true);
        expect((yield* handle.stat).size).toBe(BigInt(firstLine.length));
        expect(reads).toEqual(["SELECT 1;", "SELECT 2;"]);

        yield* Fiber.interrupt(dump);
        const exit = yield* Fiber.await(dump);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(yield* child.isRunning).toBe(false);
        expect(yield* handle.stat.pipe(Effect.flip)).toMatchObject({
          reason: { syscall: "fstat", cause: { code: "EBADF" } },
        });
        expect(reads).toEqual(["SELECT 1;", "SELECT 2;"]);
        expect(writes).toEqual([firstLine, "SELECT 2;\n"]);
        expect(yield* fs.readFileString(filePath)).toBe(firstLine);
        expect(out.stderrText).not.toContain("Dumped schema to");
        expect(telemetry.flushCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, stackBackendLayer("legacy"))));
    },
  );

  it.effect("json mode: emits the SQL to stdout with no machine envelope", () => {
    const { layer, out } = setup({ format: "json", isLocal: true, stdout: "CREATE SCHEMA x;\n" });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(out.stdoutText).toBe("CREATE SCHEMA x;\n");
      expect(out.messages.find((m) => m.type === "success")).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("stream-json mode: emits the SQL to stdout with no machine envelope", () => {
    const { layer, out } = setup({
      format: "stream-json",
      isLocal: true,
      stdout: "CREATE SCHEMA x;\n",
    });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(out.stdoutText).toBe("CREATE SCHEMA x;\n");
    }).pipe(Effect.provide(layer));
  });

  const UNICODE_SQL = "insert into t values ('Oranges \u{1F34A}', 'd\u00f6Terra');\n";
  const NON_ASCII_WARNING = "The dump contains non-ASCII characters";
  const PIPED_WIN32 = { platform: "win32", stdoutIsPipe: true } as const;

  // A shell pipeline gets a genuine FIFO for the pipe probe below; Bun's spawnSync
  // "pipe" stdio is a socketpair, which fstats as a socket instead.
  const ttyProbe = Effect.gen(function* () {
    const path = yield* Path.Path;
    const module = (file: string) =>
      path
        .fromFileUrl(new URL(`../../../shared/runtime/${file}`, import.meta.url))
        .pipe(Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.String))));
    const service = yield* module("tty.service.ts");
    const layer = yield* module("tty.layer.ts");
    return `import { Effect } from "effect"; import { Tty } from ${service}; import { ttyLayer } from ${layer}; Effect.runPromise(Tty.pipe(Effect.provide(ttyLayer))).then((tty) => process.stdout.write(String(tty.stdoutIsPipe)));`;
  });

  it.live.skipIf(process.platform === "win32")("classifies a real piped stdout as a pipe", () =>
    Effect.gen(function* () {
      const probe = yield* ttyProbe;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", '"$1" -e "$2" | cat', "sh", process.execPath, probe], {
          cwd: import.meta.dirname,
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const [exitCode, stdout] = yield* Effect.all(
        [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))],
        { concurrency: "unbounded" },
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("true");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live.skipIf(process.platform === "win32")(
    "classifies a file-backed stdout as not a pipe",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const file = path.join(tmp.current, "pipe-probe.txt");
        const probe = yield* ttyProbe;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exitCode = yield* spawner.exitCode(
          ChildProcess.make(
            "/bin/sh",
            ["-c", '"$1" -e "$2" > "$3"', "sh", process.execPath, probe, file],
            {
              cwd: import.meta.dirname,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "inherit",
            },
          ),
        );
        expect(exitCode).toBe(0);
        expect(yield* readUtf8(file)).toBe("false");
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("windows: warns when a piped stdout dump contains non-ASCII text", () => {
    const { layer, out } = setup({
      isLocal: true,
      stdout: UNICODE_SQL,
      ...PIPED_WIN32,
      env: { MSYSTEM: "" },
    });
    return Effect.gen(function* () {
      yield* dbDump(flags());
      expect(out.stdoutText).toBe(UNICODE_SQL);
      expect(out.stderrText).toContain("WARNING:");
      expect(out.stderrText).toContain(NON_ASCII_WARNING);
      expect(out.stderrText).toContain("re-run with --file");
    }).pipe(Effect.provide(layer));
  });

  it.effect("stays silent when a piped Windows dump writes to --file", () => {
    const { layer, out } = setup({
      isLocal: true,
      stdout: UNICODE_SQL,
      ...PIPED_WIN32,
      workdir: tmp.current,
    });
    return Effect.gen(function* () {
      yield* dbDump(flags({ file: Option.some("out.sql") }));
      const path = yield* Path.Path;
      expect(yield* readUtf8(path.join(tmp.current, "out.sql"))).toBe(UNICODE_SQL);
      expect(out.stderrText).not.toContain(NON_ASCII_WARNING);
    }).pipe(Effect.provide(layer));
  });

  const SILENT: ReadonlyArray<[string, Partial<SetupOpts>]> = [
    ["on non-Windows platforms", { stdoutIsPipe: true }],
    [
      "when stdout is not a pipe (TTY, or cmd.exe / Git Bash `>` file handle)",
      { platform: "win32" },
    ],
    [
      "in a Git Bash / MSYS session (byte-faithful mintty pipe)",
      { ...PIPED_WIN32, env: { MSYSTEM: "MINGW64" } },
    ],
    ["under a mintty terminal outside MSYS", { ...PIPED_WIN32, env: { TERM_PROGRAM: "mintty" } }],
    ["when the dump is ASCII-only", { ...PIPED_WIN32, stdout: "select 'plain \x7f';\n" }],
  ];
  for (const [scenario, over] of SILENT) {
    it.effect(`stays silent ${scenario}`, () => {
      const { layer, out } = setup({ isLocal: true, stdout: UNICODE_SQL, ...over });
      return Effect.gen(function* () {
        yield* dbDump(flags());
        expect(out.stdoutText).toBe(over.stdout ?? UNICODE_SQL);
        expect(out.stderrText).not.toContain(NON_ASCII_WARNING);
      }).pipe(Effect.provide(layer));
    });
  }

  describe("managed stack dump", () => {
    /* The stack lookup canonicalizes the project root, so it must exist on disk. */
    const projectDir = useTempWorkdir("db-dump-stack-");
    for (const runtime of ["native", "docker"] as const) {
      it.effect(`streams schema output through the ${runtime} stack tool`, () => {
        const { layer, out } = setup({ isLocal: true, stdout: "", workdir: projectDir.current });
        return Effect.gen(function* () {
          yield* dbDump(flags());
          expect(out.stdoutText).toContain('CREATE TABLE IF NOT EXISTS "public"');
        }).pipe(
          Effect.provide(
            Layer.mergeAll(layer, stackBackendLayer("stack"), managedDumpStackApi(runtime)),
          ),
        );
      });
    }
  });
});

describe("db dump permissions through the real resolver and cache", () => {
  const tmp = useTempWorkdir("supabase-db-dump-");
  const IPV6_STDERR =
    'could not translate host name "db.abcdefghijklmnopqrst.invalid" to address: No address associated with hostname';
  const asLines = (requests: ReadonlyArray<StubbedRequest>) =>
    requests.map(({ method, path }) => `${method} ${path}`);
  const poolerRequest = `GET /v1/projects/${VALID_REF}/config/database/pooler`;
  const loginRoleRequest = `POST /v1/projects/${VALID_REF}/cli/login-role`;
  const banListRequest = `POST /v1/projects/${VALID_REF}/network-bans/retrieve`;

  it.effect("mints a login role and fills the cache for a --remote=<ref> target", () => {
    const { layer, out, projectHttp } = setup({
      workdir: tmp.current,
      realLayers: true,
      stdout: "CREATE SCHEMA x;\n",
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* dbDump(flags({ remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const) })).pipe(
        Effect.provide(layer),
      );
      expect(out.stdoutText).toBe("CREATE SCHEMA x;\n");
      expect(asLines(requests)).toEqual([poolerRequest, banListRequest, loginRoleRequest]);
      expect(projectHttp.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({
        command: "db dump",
        activeFlags: { remote: VALID_REF },
        requests: [...asRecordedRequests(requests), ...projectHttp.calls],
        exact: true,
      });
      // The resolve-phase calls belong to the database config block itself, not to the
      // fallback block, which declares the same operations.
      assertBlockDrift(dbConfig, {
        activeFlags: { remote: VALID_REF },
        requests: asRecordedRequests(requests),
        exact: true,
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
  });

  it.effect("does not mint a login role when --password is given", () => {
    const { layer, projectHttp } = setup({
      workdir: tmp.current,
      realLayers: true,
      stdout: "CREATE SCHEMA x;\n",
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* dbDump(
        flags({
          remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const),
          password: Option.some("secret"),
        }),
      ).pipe(Effect.provide(layer));
      expect(asLines(requests)).toEqual([poolerRequest]);
      assertPermissionDrift({
        command: "db dump",
        activeFlags: { remote: VALID_REF, password: true },
        requests: [...asRecordedRequests(requests), ...projectHttp.calls],
        exact: true,
      });
      // The resolve-phase calls belong to the database config block itself, not to the
      // fallback block, which declares the same operations.
      assertBlockDrift(dbConfig, {
        activeFlags: { remote: VALID_REF, password: true },
        requests: asRecordedRequests(requests),
        exact: true,
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
  });

  it.effect(
    "makes no Management API request for the default local target and caches nothing",
    () => {
      const { layer, projectHttp } = setup({
        workdir: tmp.current,
        realLayers: true,
        stdout: "CREATE SCHEMA x;\n",
      });
      const requests: Array<StubbedRequest> = [];
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* stubManagementApi(requests, () => undefined);
        yield* dbDump(flags()).pipe(Effect.provide(layer));
        expect(requests).toEqual([]);
        expect(projectHttp.calls).toEqual([]);
        expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(false);
        assertPermissionDrift({
          command: "db dump",
          activeFlags: {},
          requests: [],
          exact: true,
        });
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
    },
  );

  it.effect("retries through the pooler after a container IPv6 failure", () => {
    const { layer, docker, projectHttp } = setup({
      workdir: tmp.current,
      realLayers: true,
      results: [
        { exitCode: 1, stderr: IPV6_STDERR },
        { exitCode: 0, stdout: "CREATE SCHEMA x;\n" },
      ],
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      yield* reachableDirectHost;
      const fs = yield* FileSystem.FileSystem;
      // No --remote=<ref>: the linked ref comes from the saved file, so only the fallback block
      // accounts for the pooler config request.
      yield* fs.makeDirectory(`${tmp.current}/supabase/.temp`, { recursive: true });
      yield* fs.writeFileString(`${tmp.current}/supabase/.temp/project-ref`, VALID_REF);
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* dbDump(flags({ remote: REMOTE_LINKED })).pipe(Effect.provide(layer));
      expect(docker.allOpts).toHaveLength(2);
      expect(docker.allOpts[1]?.env["PGHOST"]).toBe("aws-0-us-east-1.pooler.supabase.com");
      expect(asLines(requests)).toEqual([
        loginRoleRequest,
        poolerRequest,
        banListRequest,
        loginRoleRequest,
      ]);
      assertPermissionDrift({
        command: "db dump",
        activeFlags: { remote: true },
        requests: [...asRecordedRequests(requests), ...projectHttp.calls],
        exact: true,
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
  });
});
