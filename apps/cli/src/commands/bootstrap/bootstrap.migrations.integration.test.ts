import { createHash } from "node:crypto";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { mockOutput } from "../../../tests/helpers/mocks.ts";
import {
  DbConnection,
  type DbBatchStatement,
} from "../../command-internal/db-connection.service.ts";
import { DbExecError } from "../../command-internal/db-connection.errors.ts";
import { applyHostedMigrations } from "./bootstrap.migrations.ts";

const filename = "20260101000000_fixture.sql";
const sql = "create table public.hosted_fixture (id integer);";
const statements = [sql.slice(0, -1)];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const templateId = digest("fixture");
const receipt = { migration_id: digest(filename), content_hash: digest(sql) };
const historyRow = { version: "20260101000000", name: "fixture", statements };

const fixture = Effect.fn("HostedMigrationFixture")(function* (
  options: {
    history?: ReadonlyArray<Record<string, unknown>>;
    receipts?: ReadonlyArray<Record<string, unknown>>;
    files?: Readonly<Record<string, string>>;
    failHistoryInsert?: boolean;
    historyChanged?: boolean;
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
                  return yield* new DbExecError({ message: "duplicate migration version" });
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
                  : [...(options.receipts ?? [])]
                      .filter(
                        (row) =>
                          row["template_id"] === undefined || row["template_id"] === params?.[0],
                      )
                      .map(({ template_id: _templateId, ...row }) => row),
            );
          },
        }),
    }),
  );
  return {
    batches,
    executed,
    queries,
    apply: applyHostedMigrations({
      workdir,
      templateIdentity: "fixture",
      conn: {
        host: "db.example",
        port: 5432,
        user: "postgres",
        password: "",
        database: "postgres",
      },
      dnsResolver: "native",
    }).pipe(Effect.provide(layer)),
  };
});

describe("hosted migration history", () => {
  it.effect("claims the standard version before SQL and records both ledgers in one batch", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      yield* test.apply;
      const batch = test.batches.find((batch) => batch.some((op) => op.sql === statements[0]))!;
      expect(batch[1]?.sql).toContain("LOCK TABLE supabase_migrations.schema_migrations");
      expect(batch[2]?.sql).toContain("IS NOT DISTINCT FROM");
      expect(batch[2]?.params).toEqual([
        historyRow.version,
        null,
        templateId,
        receipt.migration_id,
        null,
      ]);
      expect(batch[3]?.params).toEqual([historyRow.version, historyRow.name, statements]);
      expect(batch[4]?.sql).toBe(statements[0]);
      expect(batch.at(-1)?.sql).toContain("INSERT INTO supabase_migrations.bootstrap_migrations");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "backfills standard history for a matching legacy bootstrap receipt without replay",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture({ receipts: [receipt] });
        yield* test.apply;
        expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
        expect(test.executed.some((op) => op.params?.[0] === historyRow.version)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { history: [{ ...historyRow, statements: null }] },
    { history: [{ ...historyRow, statements: ["select 1"] }] },
    { receipts: [{ ...receipt, content_hash: "changed" }] },
    { receipts: [{ ...receipt, migration_id: digest("20260101000000_renamed.sql") }] },
  ])("rejects unverifiable or changed existing history: %j", (options) =>
    Effect.gen(function* () {
      const test = yield* fixture(options);
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error._tag).toBe("BootstrapInvalidTemplateError");
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("does not execute SQL when a concurrent run claims its version first", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ failHistoryInsert: true });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error.message).toContain("duplicate migration version");
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("ignores legacy receipts owned by other templates", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        receipts: [
          { ...receipt, template_id: digest("another-template"), content_hash: "different" },
        ],
      });
      yield* test.apply;
      expect(test.queries.find((query) => query.sql.includes("bootstrap_migrations"))).toEqual({
        sql: "SELECT migration_id, content_hash FROM supabase_migrations.bootstrap_migrations WHERE template_id = $1",
        params: [templateId],
      });
      expect(test.executed.some((op) => op.sql === statements[0])).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([{}, { history: [historyRow] }, { receipts: [receipt] }])(
    "revalidates history under the lock before applying or skipping: %j",
    (options) =>
      Effect.gen(function* () {
        const test = yield* fixture({ ...options, historyChanged: true });
        const error = yield* test.apply.pipe(Effect.flip);
        expect(error.message).toContain("Migration history changed");
        expect(test.executed.some((op) => op.sql === statements[0])).toBe(false);
        expect(test.executed.some((op) => op.sql.startsWith("INSERT INTO"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("rejects duplicate local versions before connecting or applying SQL", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ files: { [filename]: sql, "20260101000000_other.sql": sql } });
      const error = yield* test.apply.pipe(Effect.flip);
      expect(error.message).toContain("unique migration versions");
      expect(test.batches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
