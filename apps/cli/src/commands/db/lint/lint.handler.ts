import { Effect, Option } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import { hostedMutationPreapproval } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { resolveTargetAndRegisterLinkedProject } from "../../../command-internal/target/resolve-target.ts";
import { CommandUX, ManagedExit } from "../../../command-internal/command-executor.ts";
import { failsOn } from "../../../command-internal/fail-on.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import type { DbSession } from "../../../command-internal/db-connection.service.ts";
import { USER_SCHEMA_EXCLUDED_PATTERNS } from "../../../command-internal/supabase-managed.ts";
import type { DbLintFlags } from "./lint.command.ts";
import {
  DbLintBeginTxError,
  DbLintEnableCheckError,
  DbLintFailOnError,
  DbLintListSchemasError,
  DbLintMalformedJsonError,
  DbLintQueryError,
} from "./lint.errors.ts";
import {
  filterLintResult,
  LINT_ALLOWED_LEVELS,
  LINT_LEVEL_ENUM,
  type LintResult,
  parseLintResult,
} from "./lint.format.ts";
import {
  CHECK_SCHEMA_ALL_ERRORS_SCRIPT,
  CHECK_SCHEMA_SCRIPT,
  ENABLE_PGSQL_CHECK,
  LIST_SCHEMAS_SQL,
} from "./lint.lint-sql.ts";

const asString = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value);

/** Lists the user schemas — used when `--schema` is omitted. */
const listUserSchemas = Effect.fn("DbLint.listUserSchemas")(function* (session: DbSession) {
  const rows = yield* session
    .query(LIST_SCHEMAS_SQL, [USER_SCHEMA_EXCLUDED_PATTERNS])
    .pipe(
      Effect.mapError(
        (cause) =>
          new DbLintListSchemasError({ message: `failed to list schemas: ${cause.message}` }),
      ),
    );
  return rows.map((row) => asString(row["nspname"]));
});

/** Runs the pgsql_check-based lint, minus the transaction setup the handler owns. */
const lintDatabase = Effect.fn("DbLint.lintDatabase")(function* (
  session: DbSession,
  schemaFlags: ReadonlyArray<string>,
  checkScript: string,
) {
  const ux = yield* CommandUX;
  const schemas = schemaFlags.length > 0 ? schemaFlags : yield* listUserSchemas(session);
  yield* Effect.annotateCurrentSpan({ "schema.count": schemas.length });

  yield* session.exec(ENABLE_PGSQL_CHECK).pipe(
    Effect.mapError(
      (cause) =>
        new DbLintEnableCheckError({
          message: `failed to enable pgsql_check: ${cause.message}`,
        }),
    ),
  );

  const results: Array<LintResult> = [];
  for (const schema of schemas) {
    yield* ux.writeStderrLine(`Linting schema: ${schema}`);
    const rows = yield* session
      .query(checkScript, [schema])
      .pipe(
        Effect.mapError(
          (cause) => new DbLintQueryError({ message: `failed to query rows: ${cause.message}` }),
        ),
      );
    for (const row of rows) {
      const name = asString(row["proname"]);
      const data = asString(row["plpgsql_check_function"]);
      const result = yield* Effect.try({
        try: () => parseLintResult(data, `${schema}.${name}`),
        catch: (cause) =>
          new DbLintMalformedJsonError({
            message: `failed to parse lint result: ${String(cause)}`,
          }),
      });
      results.push(result);
    }
  }
  return results;
});

export const dbLint = Effect.fn("db.lint")(function* (flags: DbLintFlags) {
  const ux = yield* CommandUX;
  const dnsResolver = yield* DnsResolverFlag;
  const resolver = yield* DbConfigResolver;
  const dbConn = yield* DbConnection;
  const target = yield* resolveTargetAndRegisterLinkedProject(flags);

  const level = Option.getOrElse(flags.level, () => "warning");
  const failOn = Option.getOrElse(flags.failOn, () => "none");

  // `flags.schema` is already CSV-parsed and validated by
  // `Flag.mapTryCatch(parseSchemaFlags)` at the command definition.
  const schemaFlags = flags.schema;
  const checkScript =
    flags.ignore.length > 0 ? CHECK_SCHEMA_ALL_ERRORS_SCRIPT : CHECK_SCHEMA_SCRIPT;

  const cfg = yield* resolver.resolveConnection({
    target,
    dnsResolver,
    password: Option.none(),
    networkBanRemoval: yield* hostedMutationPreapproval,
  });

  yield* Effect.annotateCurrentSpan({
    "db.is_local": cfg.isLocal,
    "db.lint.level": level,
    "db.lint.fail_on": failOn,
  });

  const results = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* dbConn.connect(cfg.conn, { isLocal: cfg.isLocal, dnsResolver });
      yield* session.exec("begin").pipe(
        Effect.mapError(
          (cause) =>
            new DbLintBeginTxError({
              message: `failed to begin transaction: ${cause.message}`,
            }),
        ),
      );
      // Lint never commits. Report rollback failure on stderr without failing the command.
      return yield* lintDatabase(session, schemaFlags, checkScript).pipe(
        Effect.ensuring(
          session.exec("rollback").pipe(Effect.catch((cause) => ux.writeStderrLine(cause.message))),
        ),
      );
    }),
  );

  const filtered = filterLintResult(results, LINT_LEVEL_ENUM.toEnum(level), flags.ignore);
  if (results.length > 0) {
    yield* Effect.annotateCurrentSpan({ "db.lint.issue_count": filtered.length });
  }

  const failOnLevel = LINT_LEVEL_ENUM.toEnum(failOn);
  const failed = failsOn(
    filtered.flatMap((result) => result.issues),
    (issue) => issue.level,
    failOnLevel,
    LINT_LEVEL_ENUM,
  );
  return {
    output: { results: filtered, message: "db lint" as const },
    exit: failed
      ? ManagedExit.failure(
          new DbLintFailOnError({
            message: `fail-on is set to ${LINT_ALLOWED_LEVELS[failOnLevel]}, non-zero exit`,
          }),
        )
      : undefined,
    hookData: { rawEmpty: results.length === 0 },
  };
});
