import { Data, Effect, FileSystem, Path } from "effect";
import type { DatabaseInstance } from "@supabase/stack/effect";
import { preloadEntries, preloadLibraryName } from "@supabase/stack/internal/preload";
import { Output } from "../shared/output/output.service.ts";
import { applyDatabaseWebhooks, ensureStackWebhookSchema } from "./db-bootstrap/db-setup.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import { DbConnection, type DbSession } from "./db-connection.service.ts";
import type { DbConfigValues } from "./db-config.read.ts";
import { migrateAndSeed } from "./migrate-and-seed.ts";
import { MigrationChecksBlockedError } from "./migration-checks.ts";
import { StackCatalogSetup, type StackCatalogSetupInput } from "./stack-catalog-setup.ts";

/**
 * Failure while applying the CLI-owned database bootstrap steps: the database address is
 * `unavailable`, the connection failed (`connect`), or a bootstrap statement failed (`apply`).
 */
export class StackBootstrapError extends Data.TaggedError("StackBootstrapError")<{
  readonly reason: "unavailable" | "connect" | "apply";
  readonly message: string;
  readonly cause?: unknown;
}> {}

const bootstrapError =
  (reason: StackBootstrapError["reason"]) =>
  (error: unknown): StackBootstrapError =>
    new StackBootstrapError({
      reason,
      message:
        typeof error === "object" && error !== null && "message" in error
          ? String(error.message)
          : String(error),
      cause: error,
    });

const databaseConn = Effect.fn("StackBootstrap.databaseConnection")(function* (
  database: DatabaseInstance,
) {
  const credentials = yield* database.credentials({ from: "host" });
  const conn = yield* parseConnectionString(credentials.databaseUrl ?? "");
  if (conn === undefined)
    return yield* new StackBootstrapError({
      reason: "unavailable",
      message: "failed to parse stack database URL",
    });
  return conn;
});

const withDatabaseSession = <A, E, R>(
  database: DatabaseInstance,
  body: (session: DbSession) => Effect.Effect<A, E, R>,
  user?: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dbConn = yield* DbConnection;
      const conn = yield* databaseConn(database).pipe(
        Effect.catchTag("StackError", (cause) => Effect.fail(bootstrapError("unavailable")(cause))),
      );
      const session = yield* dbConn
        .connect(user === undefined ? conn : { ...conn, user }, {
          isLocal: true,
          dnsResolver: "native",
        })
        .pipe(Effect.mapError(bootstrapError("connect")));
      // A blocked security check keeps its own code and suggestion.
      return yield* body(session).pipe(
        Effect.mapError((error) =>
          error instanceof MigrationChecksBlockedError ? error : bootstrapError("apply")(error),
        ),
      );
    }),
  );

/**
 * Applies only the webhook setup to an already initialized database, creating the
 * `supabase_functions` schema first when it is missing.
 */
export const applyStackWebhooksOnly = (
  database: DatabaseInstance,
  webhooksEnabled: boolean,
  stackId: string,
): Effect.Effect<void, StackBootstrapError, DbConnection | FileSystem.FileSystem | Path.Path> =>
  withDatabaseSession(database, (session) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A running server keeps the preload list it started with, even after the config allows pg_net.
      if (webhooksEnabled) {
        const [row] = yield* session.query(
          "SELECT current_setting('shared_preload_libraries') AS preload",
        );
        const preload = row?.["preload"];
        if (
          typeof preload !== "string" ||
          !preloadEntries(preload).some((entry) => preloadLibraryName(entry) === "pg_net")
        )
          return yield* new StackBootstrapError({
            reason: "apply",
            message: `Database webhooks need pg_net, which the running database did not load. Run \`supabase stack stop --stack ${stackId}\`, then \`supabase stack start --stack ${stackId}\` to apply the preload settings.`,
          });
      }
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-stack-webhooks-" });
      yield* ensureStackWebhookSchema(session, fs, path, tmpDir);
      yield* applyDatabaseWebhooks(session, fs, path, tmpDir, webhooksEnabled);
    }),
  );

/** Project migrations and seeds applied after the stack catalog. */
interface StackMigrations {
  readonly workdir: string;
  readonly toml: Pick<
    DbConfigValues,
    | "migrationsEnabled"
    | "seed"
    | "pgDelta"
    | "schemaPaths"
    | "webhooksEnabled"
    | "configFile"
    | "migrationChecks"
    | "apiSchemas"
  >;
  readonly experimental: boolean;
  /** Applies migrations up to this version; omitted applies all of them. */
  readonly version?: string;
}

const applyStackMigrateAndSeed = (
  database: DatabaseInstance,
  migrations: StackMigrations,
): Effect.Effect<
  void,
  StackBootstrapError | MigrationChecksBlockedError,
  DbConnection | FileSystem.FileSystem | Path.Path | Output
> =>
  withDatabaseSession(
    database,
    (session) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { toml } = migrations;
        yield* migrateAndSeed(session, fs, path, migrations.workdir, migrations.version ?? "", {
          migrationsEnabled: toml.migrationsEnabled,
          seed: toml.seed,
          experimental: migrations.experimental,
          pgDeltaEnabled: toml.pgDelta.enabled,
          schemaPaths: toml.schemaPaths,
          localDatabaseWebhooksEnabled: toml.webhooksEnabled,
          checks: toml,
          configFile: toml.configFile,
        });
      }),
    "postgres",
  );

/** The catalog overlay declared by a project's `config.toml`. */
export const projectCatalogOverlay = (
  toml: Pick<DbConfigValues, "webhooksEnabled" | "baseline" | "vault">,
  workdir: string,
): NonNullable<StackCatalogSetupInput["overlay"]> => ({
  webhooks: "config",
  webhooksEnabled: toml.webhooksEnabled,
  apiAutoExposeNewTables: toml.baseline.apiAutoExposeNewTables,
  vault: toml.vault,
  workdir,
});

/**
 * Initialises a started stack database: the catalog with its service schemas and overlay, then
 * the project migrations and seeds when requested.
 */
export const initializeStackDatabase = Effect.fn("StackBootstrap.initializeDatabase")(function* (
  input: StackCatalogSetupInput & { readonly migrations?: StackMigrations },
) {
  const catalog = yield* StackCatalogSetup;
  yield* catalog.apply({ target: input.target, overlay: input.overlay });
  if (input.migrations !== undefined)
    yield* applyStackMigrateAndSeed(input.target.database, input.migrations);
});
