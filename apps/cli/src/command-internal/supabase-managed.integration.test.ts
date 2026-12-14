import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ServiceCreation } from "@supabase/stack/effect";

import { RLS_CHECK_SQL } from "../commands/db/query/query.advisory.ts";
import { tableStatsSpec } from "../commands/inspect/db/table-stats/table-stats.query.ts";
import { reportIgnoreSchemas, wrapReportQuery } from "../commands/inspect/report/report.queries.ts";
import { destroyTestStack } from "../../tests/helpers/stack-cleanup.ts";
import { selection } from "../../tests/helpers/pins.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { DbConnection } from "./db-connection.service.ts";
import { dbConnectionLayer } from "./db-connection.sql-pg.layer.ts";
import { StackApi, stackApiLayer } from "./stack-api.ts";
import { MANAGED_SCHEMA_PATTERNS } from "./supabase-managed.ts";

// `pgbench` and `pgflow` are user schemas whose names an unescaped `pg_%` or `pg%` would catch.
const SETUP_SQL = `
CREATE SCHEMA pgbench; CREATE TABLE pgbench.accounts();
CREATE SCHEMA pgflow; CREATE TABLE pgflow.flows();
CREATE SCHEMA IF NOT EXISTS etl; CREATE TABLE etl.exposed();
CREATE SCHEMA IF NOT EXISTS _realtime; CREATE TABLE _realtime.hidden();
`;

describe("managed-schema exclusions against a live database", { timeout: 180_000 }, () => {
  it.live("skip only Supabase-managed schemas in inspect, the report and the RLS advisory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "cli-managed-schemas-" });
        const api = yield* StackApi;
        const stack = yield* api.create({
          projectRoot: root,
          stateRoot: `${root}/stacks`,
          cacheRoot: `${root}/cache`,
          runtime: "native",
        });
        yield* Effect.addFinalizer(() => destroyTestStack(stack));
        const creation: Extract<ServiceCreation, { service: "database" }> = {
          service: "database",
          pin: selection.database,
          config: {
            databasePassword: Redacted.make("cli-managed-schemas-password"),
            jwtSecret: Redacted.make("cli-managed-schemas-jwt-secret-at-least-32-chars"),
            jwtExpiry: 3600,
          },
          endpoints: { sql: { port: "auto" } },
        };
        const [database] = yield* stack.composition.supabase([creation]);
        if (database === undefined) return yield* Effect.die("database was not composed");
        yield* database.start;
        yield* database.ready;
        const url = (yield* database.credentials({ from: "host" })).databaseUrl;
        const host = url === undefined ? undefined : yield* parseConnectionString(url);
        if (host === undefined) return yield* Effect.die("host database URL missing");

        const db = yield* DbConnection;
        const session = yield* db.connect(host, { isLocal: true, dnsResolver: "native" });
        yield* session.exec(SETUP_SQL);
        const userTables = (names: ReadonlyArray<string>) =>
          names.filter((name) => /^(pgbench|pgflow|etl|_realtime)\./u.test(name)).toSorted();

        const inspected = yield* session.query(tableStatsSpec.sql, [MANAGED_SCHEMA_PATTERNS]);
        expect(userTables(inspected.map((row) => String(row["name"])))).toEqual([
          "pgbench.accounts",
          "pgflow.flows",
        ]);

        const csv = new TextDecoder().decode(
          yield* session.copyToCsv(wrapReportQuery(tableStatsSpec.sql, reportIgnoreSchemas())),
        );
        expect(userTables(csv.split("\n").map((line) => line.split(",")[0] ?? ""))).toEqual([
          "pgbench.accounts",
          "pgflow.flows",
        ]);

        const unprotected = yield* session.query(RLS_CHECK_SQL, [
          ["pgbench", "pgflow", "etl", "_realtime"],
        ]);
        expect(unprotected.map((row) => row["table_name"])).toEqual([
          "etl.exposed",
          "pgbench.accounts",
          "pgflow.flows",
        ]);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(FetchHttpClient.layer, dbConnectionLayer, stackApiLayer).pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
