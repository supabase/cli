import { Effect, FileSystem, Path } from "effect";
import { isSqlState } from "../../command-internal/connect-errors.ts";
import { DbConnectError } from "../../command-internal/db-connection.errors.ts";
import {
  DbConnection,
  type DbBatchStatement,
  type PgConnInput,
} from "../../command-internal/db-connection.service.ts";
import { listLocalMigrations } from "../../command-internal/migration-list.ts";
import {
  hasTransactionControl,
  isPipelineIncompatible,
  revertsToLoginRole,
} from "../../command-internal/migration-apply.ts";
import {
  createMigrationTable,
  INSERT_MIGRATION_VERSION,
  MIGRATE_FILE_PATTERN,
  sortMigrationPathsByVersion,
} from "../../command-internal/migration-history.ts";
import { parseMigrationContent } from "../../command-internal/migration-file.ts";
import { BootstrapInvalidTemplateError } from "./bootstrap.errors.ts";

const invalid = (message: string) => new BootstrapInvalidTemplateError({ message });

export const prepareHostedMigrations = Effect.fn("bootstrap.hosted.prepareMigrations")(function* (
  workdir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* listLocalMigrations(fs, path, path.join(workdir, "supabase", "migrations"));
  const migrations = yield* Effect.forEach(sortMigrationPathsByVersion(files), (file) =>
    Effect.gen(function* () {
      const sql = yield* fs.readFileString(file);
      const parsed = parseMigrationContent(sql);
      if (
        parsed.transactionMode !== "transactional" ||
        parsed.statements.some(
          (statement) => hasTransactionControl(statement) || isPipelineIncompatible(statement),
        )
      ) {
        return yield* invalid(
          `Hosted migration ${path.basename(file)} must run inside one transaction.`,
        );
      }
      const [, version, name] = MIGRATE_FILE_PATTERN.exec(path.basename(file))!;
      return {
        file,
        version: version!,
        name: name!,
        statements: parsed.statements,
      };
    }),
  );
  if (new Set(migrations.map((migration) => migration.version)).size !== migrations.length) {
    return yield* invalid("Hosted migrations must have unique migration versions.");
  }
  return migrations;
});

type HostedMigrations = Effect.Success<ReturnType<typeof prepareHostedMigrations>>;

export const applyHostedMigrations = Effect.fn("bootstrap.hosted.applyMigrations")(
  function* (input: {
    readonly migrations: HostedMigrations;
    readonly conn: PgConnInput;
    readonly dnsResolver: "native" | "https";
  }) {
    const migrations = input.migrations;
    if (migrations.length === 0) return;
    const path = yield* Path.Path;
    const database = yield* DbConnection;
    const session = yield* database.connect(input.conn, {
      isLocal: false,
      dnsResolver: input.dnsResolver,
    });
    yield* createMigrationTable(session);
    const history = yield* session.query(
      "SELECT version, name, statements FROM supabase_migrations.schema_migrations ORDER BY version",
    );
    const historyByVersion = new Map(history.map((row) => [row["version"], row]));
    for (const migration of migrations) {
      const previous = historyByVersion.get(migration.version);
      if (previous !== undefined) {
        const statements = previous["statements"];
        const matches =
          previous["name"] === migration.name &&
          Array.isArray(statements) &&
          statements.length === migration.statements.length &&
          statements.every((statement, index) => statement === migration.statements[index]);
        if (!matches) {
          return yield* invalid(
            `Hosted migration ${path.basename(migration.file)} conflicts with the database migration history. Restore the original migration and reconcile its history before retrying.`,
          );
        }
      }
    }
    for (const migration of migrations) {
      const previous = historyByVersion.get(migration.version);
      const operations: Array<DbBatchStatement> = [
        { sql: "RESET ALL" },
        { sql: "BEGIN" },
        { sql: "SET LOCAL lock_timeout = '4s'" },
        {
          sql: "LOCK TABLE supabase_migrations.schema_migrations IN SHARE ROW EXCLUSIVE MODE",
        },
        { sql: "SET LOCAL lock_timeout = DEFAULT" },
        {
          sql: `SELECT 1 / CASE WHEN
            (SELECT to_jsonb(history) FROM (
              SELECT version, name, statements FROM supabase_migrations.schema_migrations WHERE version = $1
            ) AS history) IS NOT DISTINCT FROM $2::jsonb
            THEN 1 ELSE 0 END`,
          params: [migration.version, previous === undefined ? null : JSON.stringify(previous)],
        },
      ];
      if (previous === undefined) {
        operations.push({
          sql: INSERT_MIGRATION_VERSION,
          params: [migration.version, migration.name, migration.statements],
        });
      }
      if (previous === undefined) {
        for (const sql of migration.statements) {
          operations.push({ sql });
          if (session.restoreRoleSql !== undefined && revertsToLoginRole(sql)) {
            operations.push({ sql: session.restoreRoleSql });
          }
        }
      }
      if (session.restoreRoleSql !== undefined) {
        operations.push({ sql: session.restoreRoleSql });
      }
      operations.push({ sql: "COMMIT" });
      yield* session.execBatch(operations).pipe(
        Effect.mapError((error) => {
          if (error._tag === "DbConnectError") return error;
          const uncertainOutcome =
            error.code === undefined || error.code === "EPIPE" || !isSqlState(error.code);
          if (uncertainOutcome) {
            return new DbConnectError({
              message: `Hosted migration ${path.basename(migration.file)} has an uncertain outcome and may already have committed: ${error.message}`,
              suggestion:
                "Retry hosted bootstrap against the same project with the original migrations. The retry checks migration history before applying or skipping each migration.",
            });
          }
          return invalid(
            error.statementIndex === 5 && error.code === "22012"
              ? "Migration history changed during hosted bootstrap. Retry to reconcile the current history."
              : `Hosted migration ${path.basename(migration.file)} failed: ${error.message}`,
          );
        }),
      );
    }
  },
  Effect.scoped,
);
