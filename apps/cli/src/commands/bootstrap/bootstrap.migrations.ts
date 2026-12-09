import { createHash } from "node:crypto";
import { Effect, FileSystem, Path } from "effect";
import {
  DbConnection,
  type DbBatchStatement,
  type PgConnInput,
} from "../../command-internal/db-connection.service.ts";
import { listLocalMigrations } from "../../command-internal/migration-list.ts";
import {
  execSqlFile,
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

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const invalid = (message: string) => new BootstrapInvalidTemplateError({ message });

export const applyHostedMigrations = Effect.fn("bootstrap.hosted.applyMigrations")(
  function* (input: {
    readonly workdir: string;
    readonly templateIdentity: string;
    readonly conn: PgConnInput;
    readonly dnsResolver: "native" | "https";
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const database = yield* DbConnection;
    const files = yield* listLocalMigrations(
      fs,
      path,
      path.join(input.workdir, "supabase", "migrations"),
    );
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
          id: digest(path.basename(file)),
          hash: digest(sql),
        };
      }),
    );
    if (migrations.length === 0) return;
    if (new Set(migrations.map((migration) => migration.version)).size !== migrations.length) {
      return yield* invalid("Hosted migrations must have unique migration versions.");
    }
    const session = yield* database.connect(input.conn, {
      isLocal: false,
      dnsResolver: input.dnsResolver,
    });
    yield* createMigrationTable(session);
    const staging = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-bootstrap-migrations-" });
    const setup = path.join(staging, "setup.sql");
    yield* fs.writeFileString(
      setup,
      "CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE TABLE IF NOT EXISTS supabase_migrations.bootstrap_migrations (template_id text NOT NULL, migration_id text NOT NULL, content_hash text NOT NULL, PRIMARY KEY (template_id, migration_id)); REVOKE ALL ON supabase_migrations.bootstrap_migrations FROM PUBLIC;",
    );
    yield* execSqlFile(session, fs, path, setup, invalid);
    const templateId = digest(input.templateIdentity);
    const applied = yield* session.query(
      "SELECT migration_id, content_hash FROM supabase_migrations.bootstrap_migrations WHERE template_id = $1",
      [templateId],
    );
    const history = yield* session.query(
      "SELECT version, name, statements FROM supabase_migrations.schema_migrations ORDER BY version",
    );
    if (
      applied.some((row) => !migrations.some((migration) => migration.id === row["migration_id"]))
    ) {
      return yield* invalid(
        "The database contains bootstrap migration receipts that cannot be matched to these files. Restore the original migration files and reconcile the standard migration history before retrying.",
      );
    }
    for (const migration of migrations) {
      const receipts = applied.filter((row) => row["migration_id"] === migration.id);
      if (receipts.some((row) => row["content_hash"] !== migration.hash)) {
        return yield* invalid(
          `Hosted migration ${path.basename(migration.file)} differs from the version already applied. Restore the original and add a new migration.`,
        );
      }
      const previous = history.find((row) => row["version"] === migration.version);
      if (previous !== undefined) {
        const statements = previous["statements"];
        const matches =
          previous["name"] === migration.name &&
          Array.isArray(statements) &&
          statements.length === migration.statements.length &&
          statements.every((statement, index) => statement === migration.statements[index]);
        if (!matches && !(statements === null && receipts.length > 0)) {
          return yield* invalid(
            `Hosted migration ${path.basename(migration.file)} conflicts with the database migration history. Restore the original migration and reconcile its history before retrying.`,
          );
        }
      }
      const operations: Array<DbBatchStatement> = [
        { sql: "SET LOCAL lock_timeout = '4s'" },
        {
          sql: "LOCK TABLE supabase_migrations.schema_migrations, supabase_migrations.bootstrap_migrations IN SHARE ROW EXCLUSIVE MODE",
        },
        {
          sql: `SELECT 1 / CASE WHEN
            (SELECT to_jsonb(history) FROM (
              SELECT version, name, statements FROM supabase_migrations.schema_migrations WHERE version = $1
            ) AS history) IS NOT DISTINCT FROM $2::jsonb
            AND (SELECT to_jsonb(receipt) FROM (
              SELECT migration_id, content_hash FROM supabase_migrations.bootstrap_migrations
              WHERE template_id = $3 AND migration_id = $4
            ) AS receipt) IS NOT DISTINCT FROM $5::jsonb
            THEN 1 ELSE 0 END`,
          params: [
            migration.version,
            previous === undefined ? null : JSON.stringify(previous),
            templateId,
            migration.id,
            receipts[0] === undefined ? null : JSON.stringify(receipts[0]),
          ],
        },
      ];
      if (previous === undefined) {
        operations.push({
          sql: INSERT_MIGRATION_VERSION,
          params: [migration.version, migration.name, migration.statements],
        });
      }
      if (previous === undefined && receipts.length === 0) {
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
      operations.push({
        sql: "INSERT INTO supabase_migrations.bootstrap_migrations (template_id, migration_id, content_hash) VALUES ($1, $2, $3) ON CONFLICT (template_id, migration_id) DO NOTHING",
        params: [templateId, migration.id, migration.hash],
      });
      yield* session
        .execBatch(operations)
        .pipe(
          Effect.mapError((error) =>
            invalid(
              error._tag === "DbExecError" && error.statementIndex === 2 && error.code === "22012"
                ? "Migration history changed during hosted bootstrap. Retry to reconcile the current history."
                : error.message,
            ),
          ),
        );
    }
  },
);
