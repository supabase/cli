import { createHash } from "node:crypto";
import { Effect, FileSystem, Path } from "effect";
import { DbConnection, type PgConnInput } from "../../command-internal/db-connection.service.ts";
import { listLocalMigrations } from "../../command-internal/migration-list.ts";
import {
  execSqlFile,
  hasTransactionControl,
  isPipelineIncompatible,
} from "../../command-internal/migration-apply.ts";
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
    const migrations = yield* Effect.forEach(files, (file) =>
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
        return { file, sql, id: digest(path.basename(file)), hash: digest(sql) };
      }),
    );
    if (migrations.length === 0) return;
    const session = yield* database.connect(input.conn, {
      isLocal: false,
      dnsResolver: input.dnsResolver,
    });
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
    for (const migration of migrations) {
      const previous = applied.find((row) => row["migration_id"] === migration.id);
      if (previous !== undefined) {
        if (previous["content_hash"] !== migration.hash)
          return yield* invalid(
            `Hosted migration ${path.basename(migration.file)} differs from the version already applied. Restore the original and add a new migration.`,
          );
        continue;
      }
      const staged = path.join(staging, `${migration.id}.sql`);
      const restoreRole =
        session.restoreRoleSql === undefined ? "" : `${session.restoreRoleSql};\n`;
      yield* fs.writeFileString(
        staged,
        `${migration.sql}\n;\n${restoreRole}INSERT INTO supabase_migrations.bootstrap_migrations (template_id, migration_id, content_hash) VALUES ('${templateId}', '${migration.id}', '${migration.hash}');\n`,
      );
      yield* execSqlFile(session, fs, path, staged, invalid, migration.file);
    }
  },
);
