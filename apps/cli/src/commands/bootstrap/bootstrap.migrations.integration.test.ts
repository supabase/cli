import * as Platform from "../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { mockOutput } from "../../../tests/helpers/mocks.ts";
import {
  DbConnection,
  type DbBatchStatement,
} from "../../command-internal/db-connection.service.ts";
import { DbConnectError, DbExecError } from "../../command-internal/db-connection.errors.ts";
import { applyHostedMigrations, prepareHostedMigrations } from "./bootstrap.migrations.ts";

const filename = "20260101000000_fixture.sql";
const sql = "create table public.hosted_fixture (id integer);";
const statements = [sql.slice(0, -1)];
const historyRow = { version: "20260101000000", name: "fixture", statements };

const fixture = Effect.fn("HostedMigrationFixture")(function* (
  options: {
    history?: ReadonlyArray<Record<string, unknown>>;
    files?: Readonly<Record<string, string>>;
    failHistoryInsert?: boolean;
    historyChanged?: boolean;
    batchError?: DbConnectError | DbExecError;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workdir = yield* fs.makeTempDirectoryScoped();
  const migrationsDir = path.join(workdir, "supabase", "migrations");
  yield* fs.makeDirectory(migrationsDir, { recursive: true });
  for (const [file, content] of Object.entries(options.files ?? { [filename]: sql })) {
    yield* fs.writeFileString(path.join(migrationsDir, file), content);
  }
  const batches: Array<ReadonlyArray<DbBatchStatement>> = [];
  const executed: Array<DbBatchStatement> = [];
  const queries: Array<{ sql: string; params?: ReadonlyArray<unknown> }> = [];
  const layer = Layer.mergeAll(
    mockOutput().layer,
    Layer.succeed(DbConnection, {
      connect: () =>
        Effect.succeed({
          extensionExists: () => Effect.succeed(false),
          copyToCsv: () => Effect.succeed(new Uint8Array()),
          queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
          exec: () => Effect.void,
          execBatch: (batch) =>
            Effect.gen(function* () {
              batches.push(batch);
              if (options.batchError) return yield* options.batchError;
              for (const statement of batch) {
                if (options.historyChanged && statement.sql.startsWith("SELECT 1 / CASE")) {
                  return yield* new DbExecError({
                    message: "division by zero",
                    code: "22012",
                    statementIndex: batch.indexOf(statement),
                  });
                }
                if (
                  options.failHistoryInsert &&
                  statement.sql.startsWith("INSERT INTO supabase_migrations.schema_migrations")
                ) {
                  return yield* new DbExecError({
                    message: "duplicate migration version",
                    code: "23505",
                  });
                }
                executed.push(statement);
              }
            }),
          query: (query, params) => {
            queries.push({ sql: query, params });
            return Effect.succeed(
              query.includes("pg_catalog.pg_attribute")
                ? [{ provisioned: true }]
                : query.includes("FROM supabase_migrations.schema_migrations")
                  ? [...(options.history ?? [])]
                  : [],
            );
          },
        }),
    }),
  );
  return {
    batches,
    executed,
    queries,
    apply: prepareHostedMigrations(workdir).pipe(
      Effect.flatMap((migrations) =>
        applyHostedMigrations({
          migrations,
          conn: {
            host: "db.example",
            port: 5432,
            user: "postgres",
            password: "",
            database: "postgres",
          },
          dnsResolver: "native",
        }),
      ),
      Effect.provide(layer),
    ),
  };
});

describe("hosted migration history", () => {
  it.effect("claims the standard version before SQL in one transaction", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      yield* test.apply;
      const batch = test.batches.find((batch) => batch.some((op) => op.sql === statements[0]))!;
      expect(batch[0]?.sql).toBe("RESET ALL");
      expect(batch[1]?.sql).toBe("BEGIN");
      expect(batch[2]?.sql).toBe("SET LOCAL lock_timeout = '4s'");
      expect(batch.at(-1)?.sql).toBe("COMMIT");
      expect(batch[3]?.sql).toContain("LOCK TABLE supabase_migrations.schema_migrations");
      expect(batch[5]?.sql).toContain("IS NOT DISTINCT FROM");
      expect(batch[5]?.params).toEqual([historyRow.version, null]);
      expect(batch[6]?.params).toEqual([historyRow.version, historyRow.name, statements]);
      expect(batch[4]?.sql).toBe("SET LOCAL lock_timeout = DEFAULT");
      expect(batch[7]?.sql).toBe(statements[0]);
      expect(test.queries.every((query) => !query.sql.includes("bootstrap_migrations"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("resets session settings before every migration file", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        files: {
          "20250101000000_dump.sql": "SELECT pg_catalog.set_config('search_path', '', false);",
          [filename]: "CREATE TABLE hosted_fixture (id integer);",
        },
      });
      yield* test.apply;
      expect(test.batches).toHaveLength(2);
      expect(test.batches.map((batch) => batch[0]?.sql)).toEqual(["RESET ALL", "RESET ALL"]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("preserves batch connection failures and their recovery suggestion", () =>
    Effect.gen(function* () {
      const failure = new DbConnectError({
        message: "connection closed",
        suggestion: "Retry using the pooler.",
      });
      const test = yield* fixture({ batchError: failure });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error).toBe(failure);
      expect(error).toMatchObject({ _tag: "DbConnectError", suggestion: failure.suggestion });
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("names the migration file when SQL fails", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        batchError: new DbExecError({
          message: "relation missing",
          code: "42P01",
          statementIndex: 7,
        }),
      });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error._tag).toBe("BootstrapInvalidTemplateError");
      expect(error.message).toContain(filename);
      expect(error.message).toContain("relation missing");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([undefined, "ECONNRESET", "EPIPE"])(
    "guides a same-project retry when a sent migration has an uncertain outcome: %s",
    (code) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          batchError: new DbExecError({
            message: "Connection terminated unexpectedly",
            code,
            statementIndex: 8,
          }),
        });
        const error = yield* test.apply.pipe(Effect.flip);
        expect(error._tag).toBe("DbConnectError");
        expect(error.message).toContain(filename);
        expect(error.message).toContain("may already have committed");
        expect(error.message).toContain("Connection terminated unexpectedly");
        expect(error).toMatchObject({
          suggestion: expect.stringMatching(/retry.*same project.*migration history/i),
        });
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("skips migrations already applied by the normal migration runner", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ history: [historyRow] });
      yield* test.apply;
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
      expect(
        test.executed.some((op) =>
          op.sql.startsWith("INSERT INTO supabase_migrations.schema_migrations"),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { history: [{ ...historyRow, statements: null }] },
    { history: [{ ...historyRow, statements: ["select 1"] }] },
    { history: [{ ...historyRow, name: "changed" }] },
  ])("rejects unverifiable or changed existing history: %j", (options) =>
    Effect.gen(function* () {
      const test = yield* fixture(options);
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error._tag).toBe("BootstrapInvalidTemplateError");
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects a later history conflict before applying an earlier pending migration", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        files: { "20250101000000_pending.sql": "select 1;", [filename]: sql },
        history: [{ ...historyRow, name: "changed" }],
      });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error.message).toContain("conflicts with the database migration history");
      expect(test.batches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("does not execute SQL when a concurrent run claims its version first", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ failHistoryInsert: true });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error.message).toContain("duplicate migration version");
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([{}, { history: [historyRow] }])(
    "revalidates history under the lock before applying or skipping: %j",
    (options) =>
      Effect.gen(function* () {
        const test = yield* fixture({ ...options, historyChanged: true });
        const error = yield* test.apply.pipe(Effect.flip);
        expect(error.message).toContain("Migration history changed");
        expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
        expect(test.executed.some((op) => op.sql.startsWith("INSERT INTO"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects duplicate local versions before connecting or applying SQL", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ files: { [filename]: sql, "20260101000000_other.sql": sql } });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error.message).toContain("unique migration versions");
      expect(test.batches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});
