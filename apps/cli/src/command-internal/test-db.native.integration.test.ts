import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { FetchHttpClient } from "effect/http";
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, Option, Redacted, Schedule } from "effect";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { CommandRuntime } from "../shared/runtime/command-runtime.service.ts";
import { mockOutput, mockProcessControl, mockTty } from "../../tests/helpers/mocks.ts";
import {
  mockCommandSettings,
  mockTelemetryStateTracked,
} from "../../tests/helpers/command-mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { ProjectRefResolver } from "../config/project-ref.service.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { DbConfigResolver } from "./db-config.service.ts";
import { BundledPostgresClient } from "./bundled-postgres-client.ts";
import { dbConnectionLayer } from "./db-connection.sql-pg.layer.ts";
import { DbConnection } from "./db-connection.service.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { DebugFlag, DnsResolverFlag, NetworkIdFlag, OutputFlag, YesFlag } from "./global-flags.ts";
import { TargetPolicy } from "./target/target-policy.ts";
import { StackApi, stackApiLayer } from "./stack-api.ts";
import { stackBackendLayer } from "./stack-backend.ts";
import { testDb } from "./test-db.handler.ts";
import { runTestDbCommand } from "./test-db.command-handler.ts";
import { DockerRun } from "./docker-run.service.ts";
import { StackError } from "@supabase/stack/effect";
import type { InitializationCommandOptions, PostgresCommandOptions } from "@supabase/stack/effect";
import type { Stack } from "@supabase/stack/effect";
import type { InitializationCommand, PostgresCommand } from "@supabase/stack/commands";
import { destroyTestStack } from "../../tests/helpers/stack-cleanup.ts";
import { cliConfigValuesTestLayer } from "../../tests/helpers/config-values-layer.ts";
import { selection } from "../../tests/helpers/pins.ts";

const runtimes = ["native", "docker"] as const;
const liveStackApi = stackApiLayer.pipe(Layer.provide([NodeServices.layer, NodeCrypto.layer]));

const databaseCreation = {
  service: "database" as const,
  pin: selection.database,
  config: {
    databasePassword: Redacted.make("cli-pgtap-password"),
    jwtSecret: Redacted.make("cli-pgtap-jwt-secret-at-least-thirty-two-characters"),
    jwtExpiry: 3600,
  },
  endpoints: { sql: { port: "auto" as const } },
};

const flags = (path: string) => ({
  paths: [path],
  jobs: Option.none<number>(),
  remote: Option.none(),
  dbUrl: Option.none<string>(),
  linked: false,
  local: true,
  projectRef: Option.none<string>(),
});

describe("managed test db pgTAP", { timeout: 180_000 }, () => {
  for (const runtime of runtimes) {
    it.live(`${runtime} streams pgTAP through test db and ends an interrupted run's backend`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "cli-test-db-" });
          const tests = `${root}/tests`;
          yield* fs.makeDirectory(tests);
          const passing = `${tests}/passing.sql`;
          const failing = `${tests}/failing.sql`;
          const sleeping = `${root}/sleeping.sql`;
          yield* fs.writeFileString(
            passing,
            "SELECT plan(1); SELECT is(current_user::text, 'postgres', 'runs as postgres'); SELECT * FROM finish();\n",
          );
          yield* fs.writeFileString(
            failing,
            "SELECT plan(1); SELECT fail('managed pgTAP failure'); SELECT * FROM finish();\n",
          );
          yield* fs.writeFileString(
            sleeping,
            "SELECT plan(1); SELECT pg_sleep(123.4); SELECT pass('slept'); SELECT * FROM finish();\n",
          );

          const api = yield* StackApi;
          const stack = yield* Effect.acquireRelease(
            api.create({
              projectRoot: root,
              stateRoot: `${root}/stacks`,
              cacheRoot: `${root}/cache`,
              runtime,
            }),
            destroyTestStack,
          );
          const [database] = yield* stack.composition.supabase([databaseCreation]);
          if (database === undefined) return yield* Effect.die("database was not composed");
          yield* database.start;
          yield* database.ready;
          const hostCredentials = yield* database.credentials({ from: "host" });
          const databaseUrl = hostCredentials.databaseUrl;
          if (databaseUrl === undefined) return yield* Effect.die("host database URL missing");
          const hostConnection = yield* parseConnectionString(databaseUrl);
          if (hostConnection === undefined) return yield* Effect.die("invalid host database URL");
          const connection = { ...hostConnection, user: "postgres" };

          const output = mockOutput();
          const settings = mockCommandSettings({
            workdir: root,
            supabaseHome: root,
          });
          const services = Layer.mergeAll(
            settings,
            output.layer,
            mockTelemetryStateTracked().layer,
            Layer.succeed(DbConfigResolver, {
              resolveConnection: (input) =>
                Effect.succeed({
                  conn: connection,
                  isLocal: true,
                  ref: Option.none(),
                  target: input.target,
                }),
              resolvePoolerFallback: () => Effect.succeedNone,
            }),
            Layer.succeed(RuntimeInfo, {
              cwd: root,
              platform: process.platform,
              arch: process.arch,
              homeDir: root,
              execPath: process.execPath,
              pid: process.pid,
            }),
            Layer.succeed(DebugFlag, true),
            Layer.succeed(DnsResolverFlag, "native" as const),
            Layer.succeed(NetworkIdFlag, Option.none()),
            Layer.succeed(CliArgs, { args: [] }),
            Layer.succeed(TargetPolicy, { group: "selectable", consent: "no" }),
            Layer.succeed(YesFlag, false),
            Layer.succeed(OutputFlag, Option.none()),
            mockTty({ stdinIsTty: false }),
            Layer.succeed(ProjectRefResolver, {
              resolve: () => Effect.die("unused"),
              resolveForLink: () => Effect.die("unused"),
              resolveRef: () => Effect.die("unused"),
              resolveOptional: () => Effect.die("unused"),
              promptProjectRef: () => Effect.die("unused"),
            }),
            Layer.succeed(BundledPostgresClient, { run: () => Effect.die("unused") }),
            Layer.succeed(DockerRun, {
              run: () => Effect.die("unused"),
              runCapture: () => Effect.die("unused"),
              runStream: () => Effect.die("unused"),
            }),
            stackBackendLayer("stack"),
            dbConnectionLayer,
            cliConfigValuesTestLayer,
          );
          const assertPgtapDropped = Effect.gen(function* () {
            const dbConnection = yield* DbConnection;
            const session = yield* dbConnection.connect(connection, {
              isLocal: true,
              dnsResolver: "native",
            });
            expect(yield* session.extensionExists("pgtap")).toBe(false);
          });

          yield* testDb(flags(passing)).pipe(Effect.provide(services));
          expect(output.stdoutText).toContain("Result: PASS");
          yield* assertPgtapDropped.pipe(Effect.provide(services));

          const failedOutput = mockOutput();
          const failedExit = yield* Effect.exit(
            testDb(flags(failing)).pipe(Effect.provide(Layer.merge(services, failedOutput.layer))),
          );
          expect(Exit.isFailure(failedExit)).toBe(true);
          if (Exit.isFailure(failedExit)) {
            const failure = Cause.findErrorOption(failedExit.cause);
            expect(Option.isSome(failure)).toBe(true);
            if (Option.isSome(failure)) {
              expect(failure.value).toMatchObject({
                _tag: "TestDbRunError",
              });
              expect(failure.value.message).toMatch(/^error running pg_prove:/);
            }
          }
          expect(failedOutput.stdoutText).toContain("not ok");
          yield* assertPgtapDropped.pipe(Effect.provide(services));

          const parallelOutput = mockOutput();
          const parallelExit = yield* Effect.exit(
            testDb({ ...flags(tests), jobs: Option.some(2) }).pipe(
              Effect.provide(Layer.merge(services, parallelOutput.layer)),
            ),
          );
          expect(Exit.isFailure(parallelExit)).toBe(true);
          expect(parallelOutput.stdoutText).toMatch(/^ok 1 - runs as postgres$/m);
          expect(parallelOutput.stdoutText).toMatch(/^not ok 1 - managed pgTAP failure$/m);
          expect(parallelOutput.stdoutText).toContain("Result: FAIL");
          yield* assertPgtapDropped.pipe(Effect.provide(services));

          const pollValue = (
            sql: string,
            until: (value: unknown) => boolean,
            timeout: `${number} seconds`,
          ) =>
            Effect.gen(function* () {
              const dbConnection = yield* DbConnection;
              const session = yield* dbConnection.connect(connection, {
                isLocal: true,
                dnsResolver: "native",
              });
              return (yield* session.queryRaw(sql)).rows[0]?.[0];
            }).pipe(
              Effect.scoped,
              Effect.provide(services),
              Effect.repeat({ schedule: Schedule.spaced("100 millis"), until }),
              Effect.timeout(timeout),
            );
          const interrupted = yield* testDb(flags(sleeping)).pipe(
            Effect.provide(Layer.merge(services, mockOutput().layer)),
            Effect.forkScoped,
          );
          const pid = yield* pollValue(
            "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND wait_event = 'PgSleep'",
            (value) => value !== undefined,
            "60 seconds",
          ).pipe(
            Effect.raceFirst(
              Fiber.join(interrupted).pipe(
                Effect.andThen(
                  Effect.die(new Error("test db finished before a sleeping backend appeared")),
                ),
              ),
            ),
          );
          const interrupting = yield* Effect.forkScoped(Fiber.interrupt(interrupted));
          yield* pollValue(
            `SELECT count(*)::int FROM pg_stat_activity WHERE pid = ${Number(pid)}`,
            (count) => count === 0,
            "15 seconds",
          );
          yield* Fiber.join(interrupting);
          expect(Exit.hasInterrupts(yield* Fiber.await(interrupted))).toBe(true);

          if (runtime !== "native") return;
          const partialTap = "not ok 1 - managed tool failed after streaming\n";
          const jsonOutput = mockOutput({ format: "json" });
          const processControl = mockProcessControl();
          const failingCommands = (commands: Stack["commands"]) => {
            function run<E, R>(
              command: PostgresCommand,
              options: PostgresCommandOptions<E, R>,
            ): Effect.Effect<
              { readonly jobId: string; readonly exitCode: number },
              E | StackError,
              R
            >;
            function run<E = never, R = never>(
              command: InitializationCommand,
              options?: InitializationCommandOptions<E, R>,
            ): Effect.Effect<
              { readonly jobId: string; readonly exitCode: number },
              E | StackError,
              R
            >;
            function run<E, R>(
              command: PostgresCommand | InitializationCommand,
              options?: PostgresCommandOptions<E, R> | InitializationCommandOptions<E, R>,
            ) {
              if ("type" in command) return commands.run(command);
              if (options?.stdout === undefined)
                return Effect.die("Postgres command requires a stdout sink");
              const stdout = options.stdout;
              expect("args" in options && options.args?.slice(5, 7)).toEqual(["-j", "2"]);
              return Effect.gen(function* () {
                yield* stdout(new TextEncoder().encode(partialTap));
                return yield* new StackError({
                  operation: "command",
                  message: "pg_prove unavailable",
                });
              });
            }
            return run;
          };
          const failingStackApi = Layer.succeed(StackApi, {
            ...api,
            open: () =>
              Effect.succeed({
                ...stack,
                commands: {
                  ...stack.commands,
                  run: failingCommands(stack.commands),
                },
              }),
          });
          yield* runTestDbCommand({ ...flags(failing), jobs: Option.some(2) }).pipe(
            Effect.provide(
              Layer.mergeAll(
                services,
                jsonOutput.layer,
                processControl.layer,
                failingStackApi,
                Layer.succeed(CommandRuntime, {
                  commandPath: ["test", "db"],
                  commandRunId: "test-db-native",
                }),
                Layer.succeed(Analytics, {
                  capture: () => Effect.void,
                  identify: () => Effect.void,
                  alias: () => Effect.void,
                  groupIdentify: () => Effect.void,
                }),
              ),
            ),
          );
          expect(jsonOutput.stdoutText).toBe(partialTap);
          expect(jsonOutput.stderrText).toContain("pg_prove run failed: pg_prove unavailable");
          expect(processControl.exitCode).toBe(1);
          yield* assertPgtapDropped.pipe(Effect.provide(services));
        }),
      ).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, liveStackApi)),
      ),
    );
  }
});
