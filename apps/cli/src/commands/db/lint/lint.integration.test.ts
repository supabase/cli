import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";
import { CliOutput, Command } from "effect/cli";
import { vi } from "vitest";

vi.mock("node:net", (importOriginal) =>
  Promise.all([
    import("../../../../tests/helpers/refuse-invalid-db-hosts.ts"),
    importOriginal<typeof import("node:net")>(),
  ]).then(([helper, net]) => helper.refuseInvalidDbHosts(net)),
);

import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { describeDbTargetSelection } from "../../../../tests/helpers/db-target-selection.ts";
import { branchListApi } from "../../../../tests/helpers/remote-selection.ts";
import {
  emptyEnv,
  mockAnalytics,
  mockOutput,
  mockProcessControl,
} from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
  sequentialExecBatch,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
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
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { DnsResolverFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import type {
  DbConnectionInput,
  ResolvedDbConnection,
} from "../../../command-internal/db-config.types.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { DbExecError } from "../../../command-internal/db-connection.errors.ts";
import {
  DbConnection,
  type PgConnInput,
  type DbSession,
} from "../../../command-internal/db-connection.service.ts";
import { DbLintFailOnError } from "./lint.errors.ts";
import { encodeLintResults, parseLintResult } from "./lint.format.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import {
  CHECK_SCHEMA_ALL_ERRORS_SCRIPT,
  CHECK_SCHEMA_SCRIPT,
  ENABLE_PGSQL_CHECK,
  LIST_SCHEMAS_SQL,
} from "./lint.lint-sql.ts";
import { rootCommandForFeatures } from "../../../cli/root.ts";
import { normalizeCliError } from "../../../shared/output/normalize-error.ts";
import { dbLintCommand, dbLintDeclaration, type DbLintFlags } from "./lint.command.ts";

const dbLint = (flags: DbLintFlags) =>
  CommandExecutor.use((executor) => executor.run(dbLintDeclaration, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandProjectLayer,
      commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(NodeCrypto.layer)),
      mockAnalytics().layer,
    ]),
  );

const LOCAL_CONN: PgConnInput = {
  host: "127.0.0.1",
  port: 54322,
  user: "postgres",
  password: "postgres",
  database: "postgres",
};

const ERROR_ISSUE = { level: "error", message: `record "r" has no field "c"` };
const WARNING_ISSUE = { level: "warning", message: "never read variable" };
const TEMP_TABLE_ISSUE = {
  level: "error",
  message: `relation "pg_temp.scratch_rows" does not exist`,
  sqlState: "42P01",
};
const MISSING_TABLE_ISSUE = {
  level: "error",
  message: `relation "public.gone" does not exist`,
  sqlState: "42P01",
};
const NO_SUCH_TABLE_ISSUE = {
  level: "error",
  message: `relation "public.no_such_table" does not exist`,
  sqlState: "42P01",
};

type CheckedFunction = {
  readonly proname: string;
  readonly issues: ReadonlyArray<Record<string, unknown>>;
};

function checkRow(proname: string, issues: CheckedFunction["issues"]): CheckedFunction {
  return { proname, issues };
}

/* `fatal` models plpgsql_check's default `fatal_errors`: stop at the function's first error. */
function plpgsqlCheckRow(
  { proname, issues }: CheckedFunction,
  fatal: boolean,
): Record<string, unknown> {
  const firstError = issues.findIndex((issue) => issue.level === "error");
  const reported = fatal && firstError !== -1 ? issues.slice(0, firstError + 1) : issues;
  return {
    proname,
    plpgsql_check_function: JSON.stringify({ function: proname, issues: reported }),
  };
}

function mockResolver(opts: { isLocal?: boolean } = {}) {
  let resolveInput: DbConnectionInput | undefined;
  const layer = Layer.succeed(DbConfigResolver, {
    resolveConnection: (input: DbConnectionInput) => {
      resolveInput = input;
      return Effect.succeed({
        conn: LOCAL_CONN,
        isLocal: opts.isLocal ?? input.target.kind === "local",
        ref: input.target.kind === "linked" ? Option.some(input.target.ref) : Option.none(),
        target: input.target,
      } satisfies ResolvedDbConnection);
    },
    resolvePoolerFallback: () => Effect.succeedNone,
  });
  return {
    layer,
    get resolveInput() {
      return resolveInput;
    },
  };
}

const tempRoot = useTempWorkdir("supabase-db-lint-int-");

function mockConnection(opts: {
  schemas?: ReadonlyArray<string>;
  checkRows?: Record<string, ReadonlyArray<CheckedFunction>>;
  malformed?: boolean;
  enableFails?: boolean;
  queryFails?: boolean;
  listFails?: boolean;
}) {
  const execs: Array<string> = [];
  const linted: Array<string> = [];
  const checkScripts: Array<string> = [];
  let listParams: ReadonlyArray<unknown> | undefined;
  const layer = Layer.succeed(DbConnection, {
    connect: () => {
      const session: DbSession = {
        extensionExists: () => Effect.succeed(false),
        copyToCsv: () => Effect.succeed(new Uint8Array()),
        queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
        // Recorded at run-time (inside `Effect.suspend`), so a finalizer's
        // `exec("rollback")` is only logged when it actually runs.
        exec: (sql: string) =>
          Effect.suspend(() => {
            execs.push(sql);
            if (sql === ENABLE_PGSQL_CHECK && opts.enableFails === true) {
              return Effect.fail(
                new DbExecError({
                  message: `ERROR: could not open extension control file (SQLSTATE 58P01)`,
                }),
              );
            }
            return Effect.void;
          }),
        query: (sql: string, params?: ReadonlyArray<unknown>) =>
          Effect.suspend(() => {
            if (sql === LIST_SCHEMAS_SQL) {
              listParams = params;
              if (opts.listFails === true) {
                return Effect.fail(new DbExecError({ message: "permission denied" }));
              }
              return Effect.succeed((opts.schemas ?? []).map((nspname) => ({ nspname })));
            }
            if (sql === CHECK_SCHEMA_SCRIPT || sql === CHECK_SCHEMA_ALL_ERRORS_SCRIPT) {
              const schema = String(params?.[0]);
              linted.push(schema);
              checkScripts.push(sql);
              if (opts.queryFails === true) {
                return Effect.fail(new DbExecError({ message: "syntax error" }));
              }
              if (opts.malformed === true) {
                return Effect.succeed([{ proname: "f1", plpgsql_check_function: "malformed" }]);
              }
              const fatal = sql === CHECK_SCHEMA_SCRIPT;
              return Effect.succeed(
                (opts.checkRows?.[schema] ?? []).map((fn) => plpgsqlCheckRow(fn, fatal)),
              );
            }
            return Effect.succeed([]);
          }),
        // Replays a batch through exec/query so recordings and failure injection apply.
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
    get linted() {
      return linted;
    },
    get checkScripts() {
      return checkScripts;
    },
    get listParams() {
      return listParams;
    },
  };
}

/** Project-ref resolver mock; an explicit `--remote=<ref>` wins over the workdir's own ref. */
function mockProjectRef() {
  const calls: Array<string> = [];
  const layer = Layer.succeed(ProjectRefResolver, {
    resolve: () => Effect.succeed(VALID_REF),
    resolveForLink: () => Effect.succeed(VALID_REF),
    resolveRef: (flagValue: Option.Option<string>) =>
      Effect.sync(() => {
        calls.push("resolveRef");
        return {
          ref: Option.getOrElse(flagValue, () => VALID_REF),
          source: Option.isSome(flagValue) ? ("flag" as const) : ("file" as const),
          matchesLinkedRef: Option.isNone(flagValue),
        };
      }),
    resolveOptional: () => Effect.succeedSome(VALID_REF),
    promptProjectRef: () => Effect.succeed(VALID_REF),
  });
  return {
    layer,
    get calls() {
      return calls;
    },
  };
}

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  isLocal?: boolean;
  schemas?: ReadonlyArray<string>;
  checkRows?: Record<string, ReadonlyArray<CheckedFunction>>;
  malformed?: boolean;
  enableFails?: boolean;
  queryFails?: boolean;
  listFails?: boolean;
  /** Runs the real `DbConfigResolver` and linked-project cache against the temp `workdir`. */
  realLayers?: boolean;
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const resolver = mockResolver({ isLocal: opts.isLocal });
  const connection = mockConnection({
    schemas: opts.schemas,
    checkRows: opts.checkRows,
    malformed: opts.malformed,
    enableFails: opts.enableFails,
    queryFails: opts.queryFails,
    listFails: opts.listFails,
  });
  const telemetry = mockTelemetryStateTracked();
  const processControl = mockProcessControl();
  const projectRef = mockProjectRef();
  const cache = mockLinkedProjectCacheTracked();
  const http = recordingProjectHttpClient(VALID_REF);
  const layer = Layer.mergeAll(
    out.layer,
    opts.realLayers !== true
      ? resolver.layer
      : realDbConfigResolver({
          workdir: tempRoot.current,
          dbConnection: connection.layer,
          env: { SUPABASE_ACCESS_TOKEN: VALID_TOKEN },
        }),
    connection.layer,
    telemetry.layer,
    processControl.layer,
    projectRef.layer,
    opts.realLayers !== true
      ? cache.layer
      : realLinkedProjectCache({
          httpClient: http.layer,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
    mockCommandSettings({ workdir: tempRoot.current }),
    cliConfigValuesTestLayer,
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "none" }),
    Layer.succeed(YesFlag, false),
    Layer.succeed(CliArgs, { args: [] }),
    Layer.succeed(DnsResolverFlag, "native"),
    NodeServices.layer,
  );
  return { layer, out, resolver, connection, telemetry, processControl, projectRef, cache, http };
}

const flags = (over: Partial<DbLintFlags> = {}): DbLintFlags => ({
  dbUrl: over.dbUrl ?? Option.none<string>(),
  remote: over.remote ?? Option.none(),
  linked: over.linked ?? false,
  local: over.local ?? false,
  projectRef: over.projectRef ?? Option.none<string>(),
  schema: over.schema ?? [],
  level: over.level ?? Option.none<"warning" | "error">(),
  ignore: over.ignore ?? [],
  failOn: over.failOn ?? Option.none<"none" | "warning" | "error">(),
});

describe("db lint", () => {
  it.effect("lints the named schema and prints parsed issues to stdout", () => {
    const { layer, out, connection } = setup({
      schemas: [],
      checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] },
    });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] }));
      const expected = encodeLintResults([
        parseLintResult(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            issues: [ERROR_ISSUE],
          }),
          "public.f1",
        ),
      ]);
      expect(out.stdoutText).toBe(expected);
      expect(out.stderrText).toContain("Linting schema: public");
      expect(connection.execs).toEqual(["begin", ENABLE_PGSQL_CHECK, "rollback"]);
      expect(connection.checkScripts).toEqual([CHECK_SCHEMA_SCRIPT]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lints every user schema when --schema is omitted", () => {
    const { layer, out, connection } = setup({
      schemas: ["public", "private"],
      checkRows: { public: [checkRow("f1", [ERROR_ISSUE])], private: [] },
    });
    return Effect.gen(function* () {
      yield* dbLint(flags());
      expect(Array.isArray(connection.listParams?.[0])).toBe(true);
      expect(connection.linted).toEqual(["public", "private"]);
      expect(out.stderrText).toContain("Linting schema: private");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the plpgsql_check extension cannot be enabled", () => {
    const { layer } = setup({ schemas: [], enableFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(dbLint(flags({ schema: ["public"] })));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("failed to enable pgsql_check");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on malformed plpgsql_check json", () => {
    const { layer } = setup({ malformed: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(dbLint(flags({ schema: ["public"] })));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("failed to parse lint result");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("surfaces a query failure from plpgsql_check", () => {
    const { layer } = setup({ queryFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(dbLint(flags({ schema: ["public"] })));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("failed to query rows");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("surfaces a list-schemas failure", () => {
    const { layer } = setup({ listFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(dbLint(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("failed to list schemas");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints 'No schema errors found' to stderr and nothing to stdout when clean", () => {
    const { layer, out } = setup({ checkRows: { public: [] } });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] }));
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).toContain("\nNo schema errors found");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits nothing on stdout when all issues are below --level (no clean message)", () => {
    const { layer, out } = setup({ checkRows: { public: [checkRow("f1", [WARNING_ISSUE])] } });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"], level: Option.some("error") }));
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).not.toContain("No schema errors found");
    }).pipe(Effect.provide(layer));
  });

  it.effect("exits non-zero when --fail-on warning and a warning exists", () => {
    const { layer, out } = setup({ checkRows: { public: [checkRow("f1", [WARNING_ISSUE])] } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbLint(flags({ schema: ["public"], failOn: Option.some("warning") })),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(DbLintFailOnError);
          expect(failure.value.message).toBe("fail-on is set to warning, non-zero exit");
        }
      }
      expect(out.stdoutText).toContain("never read variable");
    }).pipe(Effect.provide(layer));
  });

  it.effect("exits non-zero when --fail-on error and an error exists", () => {
    const { layer } = setup({ checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbLint(flags({ schema: ["public"], failOn: Option.some("error") })),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("fail-on is set to error, non-zero exit");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not exit non-zero when --fail-on is none", () => {
    const { layer } = setup({ checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(dbLint(flags({ schema: ["public"] })));
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not trigger --fail-on warning when --level error filters the warning out", () => {
    const { layer, out } = setup({ checkRows: { public: [checkRow("f1", [WARNING_ISSUE])] } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbLint(
          flags({
            schema: ["public"],
            level: Option.some("error"),
            failOn: Option.some("warning"),
          }),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not exit non-zero on --fail-on error when the only error is ignored", () => {
    const { layer, out } = setup({
      checkRows: { public: [checkRow("uses_temp", [TEMP_TABLE_ISSUE])] },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbLint(
          flags({
            schema: ["public"],
            ignore: [{ sqlState: "42P01", text: "pg_temp." }],
            failOn: Option.some("error"),
          }),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(out.stderrText).not.toContain("No schema errors found");
    }).pipe(Effect.provide(layer));
  });

  it.effect("still fails --fail-on error on a real missing relation next to an ignored one", () => {
    const { layer, out } = setup({
      checkRows: {
        public: [
          checkRow("uses_temp", [TEMP_TABLE_ISSUE]),
          checkRow("reads_missing", [MISSING_TABLE_ISSUE]),
        ],
      },
    });
    return Effect.gen(function* () {
      const error = yield* dbLint(
        flags({
          schema: ["public"],
          ignore: [{ sqlState: "42P01", text: "pg_temp." }],
          failOn: Option.some("error"),
        }),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(DbLintFailOnError);
      expect(out.stdoutText).toContain("public.reads_missing");
      expect(out.stdoutText).not.toContain("public.uses_temp");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "still fails --fail-on error on a real error after an ignored one in the same function",
    () => {
      const { layer, out, connection } = setup({
        checkRows: { public: [checkRow("uses_temp", [TEMP_TABLE_ISSUE, NO_SUCH_TABLE_ISSUE])] },
      });
      return Effect.gen(function* () {
        const error = yield* dbLint(
          flags({
            schema: ["public"],
            ignore: [{ sqlState: "42P01", text: "pg_temp." }],
            failOn: Option.some("error"),
          }),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(DbLintFailOnError);
        expect(out.stdoutText).toContain("public.no_such_table");
        expect(out.stdoutText).not.toContain("pg_temp.scratch_rows");
        expect(connection.checkScripts).toEqual([CHECK_SCHEMA_ALL_ERRORS_SCRIPT]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("omits ignored issues from the json envelope and does not set an exit code", () => {
    const { layer, out, processControl } = setup({
      format: "json",
      checkRows: { public: [checkRow("uses_temp", [TEMP_TABLE_ISSUE])] },
    });
    return Effect.gen(function* () {
      yield* dbLint(
        flags({
          schema: ["public"],
          ignore: [{ sqlState: "42P01", text: "" }],
          failOn: Option.some("error"),
        }),
      );
      expect(JSON.parse(out.stdoutText)).toEqual({ results: [], message: "db lint" });
      expect(processControl.exitCode).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a malformed --ignore value at parse time", () => {
    const args = ["db", "lint", "--ignore", "42P01:"];
    return Effect.gen(function* () {
      const error = yield* Command.runWith(rootCommandForFeatures(), { version: "0.0.0-test" })(
        args,
      ).pipe(Effect.flip);
      expect(normalizeCliError(error).message).toBe(
        'Invalid value for flag --ignore: "42P01:". Expected: a five-character SQLSTATE such as 42P01, optionally followed by :<text>',
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          emptyEnv(),
          CliOutput.layerPresenter({ present: () => Effect.void }),
          Layer.succeed(CliArgs, { args }),
          mockOutput({ format: "text" }).layer,
        ),
      ),
    );
  });

  it.effect("keeps each repeated --ignore value in order, commas included", () => {
    const parsed: Array<DbLintFlags["ignore"]> = [];
    const command = dbLintCommand.pipe(
      Command.withHandler((flags) =>
        Effect.sync(() => {
          parsed.push(flags.ignore);
        }),
      ),
    );
    return Effect.gen(function* () {
      yield* Command.runWith(command, { version: "0.0.0-test" })([
        "--ignore",
        "42p01:before,after",
        "--ignore",
        "42703",
      ]);
      expect(parsed).toEqual([
        [
          { sqlState: "42P01", text: "before,after" },
          { sqlState: "42703", text: "" },
        ],
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          CliOutput.layerPresenter({ present: () => Effect.void }),
        ),
      ),
    );
  });

  it.effect("emits a standard success envelope in json mode", () => {
    const { layer, out } = setup({
      format: "json",
      checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] },
    });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] }));
      expect(JSON.parse(out.stdoutText)).toEqual({
        results: [{ function: "public.f1", issues: [ERROR_ISSUE] }],
        message: "db lint",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits an empty result envelope in json mode when clean", () => {
    const { layer, out } = setup({ format: "json", checkRows: { public: [] } });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] }));
      expect(JSON.parse(out.stdoutText)).toEqual({ results: [], message: "db lint" });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { queryFails: false, order: ["rollback", "release", "result", "cache", "flush"] },
    { queryFails: true, order: ["rollback", "release", "cache", "failure", "flush"] },
  ])(
    "orders cleanup, delivery and linked cache when queryFails=$queryFails",
    ({ queryFails, order }) => {
      const { layer, out } = setup({ format: "json", queryFails });
      return Effect.gen(function* () {
        const db = yield* DbConnection;
        const output = yield* Output;
        const telemetry = yield* TelemetryState;
        const calls: Array<string> = [];
        const record = (step: string) =>
          Effect.sync(() => {
            calls.push(step);
          });
        const exit = yield* dbLint(flags({ schema: ["public"], linked: true })).pipe(
          Effect.provideService(DbConnection, {
            connect: (conn, opts) =>
              db.connect(conn, opts).pipe(
                Effect.tap(() => Effect.addFinalizer(() => record("release"))),
                Effect.map((session) => ({
                  ...session,
                  exec: (sql: string) =>
                    (sql === "rollback" ? record("rollback") : Effect.void).pipe(
                      Effect.andThen(session.exec(sql)),
                    ),
                })),
              ),
          }),
          Effect.provideService(LinkedProjectCache, { cache: () => record("cache") }),
          Effect.provideService(Output, {
            ...output,
            result: (data) => record("result").pipe(Effect.andThen(output.result(data))),
            fail: (error) => record("failure").pipe(Effect.andThen(output.fail(error))),
          }),
          Effect.provideService(TelemetryState, { ...telemetry, flush: record("flush") }),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(queryFails);
        expect(calls).toEqual(order);
        expect(out.failures).toHaveLength(queryFails ? 1 : 0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("emits a result event in stream-json mode", () => {
    const { layer, out } = setup({
      format: "stream-json",
      checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] },
    });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] }));
      expect(out.events).toEqual([
        expect.objectContaining({
          type: "result",
          data: {
            results: [{ function: "public.f1", issues: [ERROR_ISSUE] }],
            message: "db lint",
          },
        }),
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("sets exit code 1 without failing the effect on fail-on in json mode", () => {
    const { layer, processControl } = setup({
      format: "json",
      checkRows: { public: [checkRow("f1", [ERROR_ISSUE])] },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        dbLint(flags({ schema: ["public"], failOn: Option.some("error") })),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(processControl.exitCode).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lints multiple pre-parsed schemas from a comma-separated --schema value", () => {
    // CSV parsing happens at `Flag.mapTryCatch` parse time; the handler receives the
    // already-split list directly.
    const { layer, connection } = setup({
      checkRows: { public: [], private: [] },
    });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public", "private"] }));
      expect(connection.linted).toEqual(["public", "private"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("mints a login role and fills the cache through the real resolver and cache", () => {
    const { layer, http } = setup({
      isLocal: false,
      checkRows: { public: [] },
      realLayers: true,
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* dbLint(
        flags({
          schema: ["public"],
          remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const),
        }),
      );
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /v1/projects/${VALID_REF}/config/database/pooler`,
        `POST /v1/projects/${VALID_REF}/network-bans/retrieve`,
        `POST /v1/projects/${VALID_REF}/cli/login-role`,
      ]);
      expect(http.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(yield* fs.exists(`${tempRoot.current}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({
        command: "db lint",
        activeFlags: { remote: VALID_REF, schema: true },
        requests: [...asRecordedRequests(requests), ...http.calls],
        exact: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(layer, NodeServices.layer)),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });

  it.effect(
    "makes no Management API request for the default local target through the real resolver and cache",
    () => {
      const { layer, http } = setup({ checkRows: { public: [] }, realLayers: true });
      const requests: Array<StubbedRequest> = [];
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* stubManagementApi(requests, () => undefined);
        yield* dbLint(flags({ schema: ["public"] }));
        expect(requests).toEqual([]);
        expect(http.calls).toEqual([]);
        expect(yield* fs.exists(`${tempRoot.current}/supabase/.temp/linked-project.json`)).toBe(
          false,
        );
        assertPermissionDrift({
          command: "db lint",
          activeFlags: { schema: true },
          requests: [],
          exact: true,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(layer, NodeServices.layer)),
        provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
      );
    },
  );

  it.effect("defaults to the local target and makes no Management API request", () => {
    const { layer, http } = setup({ checkRows: { public: [] }, realLayers: true });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      yield* stubManagementApi(requests, () => undefined);
      yield* dbLint(flags({ schema: ["public"] }));
      expect(requests).toEqual([]);
      expect(http.calls).toEqual([]);
      assertPermissionDrift({
        command: "db lint",
        activeFlags: { schema: true },
        requests: [],
        exact: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });

  it.effect("--remote=<ref> alone reaches the linked database through the real resolver", () => {
    const { layer, http } = setup({
      isLocal: false,
      checkRows: { public: [] },
      realLayers: true,
    });
    const requests: Array<StubbedRequest> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* stubManagementApi(requests, serveLinkedDatabase(VALID_REF));
      yield* dbLint(
        flags({
          schema: ["public"],
          remote: Option.some({ _tag: "Ref", ref: VALID_REF } as const),
        }),
      );
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /v1/projects/${VALID_REF}/config/database/pooler`,
        `POST /v1/projects/${VALID_REF}/network-bans/retrieve`,
        `POST /v1/projects/${VALID_REF}/cli/login-role`,
      ]);
      expect(yield* fs.exists(`${tempRoot.current}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({
        command: "db lint",
        activeFlags: { remote: VALID_REF, schema: true },
        requests: [...asRecordedRequests(requests), ...http.calls],
        exact: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(layer, NodeServices.layer)),
      provideEnv({ SUPABASE_ACCESS_TOKEN: VALID_TOKEN }),
    );
  });

  it.effect("flushes telemetry on success and on failure", () => {
    const success = setup({ checkRows: { public: [] } });
    const failure = setup({ enableFails: true });
    return Effect.gen(function* () {
      yield* dbLint(flags({ schema: ["public"] })).pipe(Effect.provide(success.layer));
      expect(success.telemetry.flushed).toBe(true);
      yield* Effect.exit(dbLint(flags({ schema: ["public"] })).pipe(Effect.provide(failure.layer)));
      expect(failure.telemetry.flushed).toBe(true);
    });
  });
});

describeDbTargetSelection("db lint", {
  dbUrl: true,
  workdir: () => tempRoot.current,
  activeFlags: { schema: true },
  attempt: ({ target }) => {
    const ctx = setup({ checkRows: { public: [] } });
    const branchApi = branchListApi();
    return {
      layer: Layer.merge(ctx.layer, branchApi.layer),
      out: ctx.out,
      run: dbLint(flags({ schema: ["public"], ...target })),
      target: () => ctx.resolver.resolveInput?.target,
      cachedRef: () => ctx.cache.cachedRef,
      branchLookups: () => branchApi.requests,
      apiRequests: () => branchApi.requests,
    };
  },
});
