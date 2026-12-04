import { Effect, type FileSystem, type Path } from "effect";

import { Output } from "../shared/output/output.service.ts";
import type { DbSession } from "./db-connection.service.ts";
import type { DbExecError } from "./db-connection.errors.ts";
import { MigrationApplyError, applyMigrationFile, applySchemaFiles } from "./migration-apply.ts";
import { loadPartialMigrations } from "./migration-history.ts";
import { enableLocalWebhooksSuggestion, isPgNetUnavailableError } from "./pg-net-guidance.ts";
import {
  type ConfigFileRef,
  configKey,
  configSetting,
  DEFAULT_CONFIG_FILE,
} from "./config-advice.ts";
import { applySeedFiles, type SeedConfig } from "./seed.ts";

/** Config consumed by `migrateAndSeed`. */
export interface MigrateAndSeedConfig {
  readonly migrationsEnabled: boolean;
  readonly seed: SeedConfig;
  /**
   * `--experimental`/`SUPABASE_EXPERIMENTAL` — combined with an empty `version` and
   * `pgDeltaEnabled === false`, switches from applying migration files to applying
   * `schemaPaths`'s declarative schema files instead.
   */
  readonly experimental: boolean;
  /** `[experimental.pgdelta] enabled`. See `experimental` above. */
  readonly pgDeltaEnabled: boolean;
  /** `db.migrations.schema_paths`; only read by the declarative branch above. */
  readonly schemaPaths: ReadonlyArray<string>;
  /**
   * Effective local `[experimental.webhooks].enabled` value. `undefined` means
   * this is not a local start/reset replay and disables local-only remediation.
   */
  readonly localDatabaseWebhooksEnabled?: boolean;
  /** The project config file the guidance points at; absent means {@link DEFAULT_CONFIG_FILE}. */
  readonly configFile?: ConfigFileRef | undefined;
}

const migrationApplyError = (
  message: string,
  dbError: DbExecError | undefined,
  localDatabaseWebhooksEnabled: boolean | undefined,
  configFile: ConfigFileRef | undefined,
): MigrationApplyError => {
  const pgNetUnavailable =
    localDatabaseWebhooksEnabled === false &&
    dbError !== undefined &&
    isPgNetUnavailableError(dbError);
  return new MigrationApplyError({
    message,
    suggestion: pgNetUnavailable ? enableLocalWebhooksSuggestion(configFile) : undefined,
    reason: pgNetUnavailable ? "local_pg_net_unavailable" : undefined,
  });
};

/** Warns a versionless `--experimental` rebuild that `schema_paths` is ignored while pg-delta is on. */
export const experimentalSchemaPathsIgnoredWarning = (
  configFile: ConfigFileRef = DEFAULT_CONFIG_FILE,
): string =>
  `WARNING: ${configKey(configFile.format, "db.migrations", "schema_paths")} is not applied while pg-delta is enabled (the default). Set ${configSetting(configFile.format, "experimental.pgdelta", "enabled", "false")} to apply schema_paths files.\n`;

/** Whether {@link experimentalSchemaPathsIgnoredWarning} applies to this rebuild. */
export const ignoresExperimentalSchemaPaths = (inputs: {
  readonly experimental: boolean;
  readonly version: string;
  readonly pgDeltaEnabled: boolean;
  readonly schemaPaths: ReadonlyArray<string>;
}): boolean =>
  inputs.experimental &&
  inputs.version.length === 0 &&
  inputs.pgDeltaEnabled &&
  inputs.schemaPaths.length > 0;

/**
 * Reapplies local migrations up to `version`, then runs seed files.
 *
 * When `experimental` is set, `version` is empty, and `pgDeltaEnabled` is false, the declarative
 * `schemaPaths` files are applied instead of migration files, via the shared
 * {@link applySchemaFiles} — bypassing `migrationsEnabled` entirely, since only
 * `applyMigrationFiles` is gated on it. Otherwise migration apply is gated on
 * `db.migrations.enabled` as usual. Seeding always runs, on either branch.
 */
export const migrateAndSeed = (
  session: DbSession,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workdir: string,
  version: string,
  config: MigrateAndSeedConfig,
) =>
  Effect.gen(function* () {
    const output = yield* Output;
    if (ignoresExperimentalSchemaPaths({ ...config, version })) {
      yield* output.raw(experimentalSchemaPathsIgnoredWarning(config.configFile), "stderr");
    }
    if (config.experimental && version.length === 0 && !config.pgDeltaEnabled) {
      yield* applySchemaFiles(
        session,
        fs,
        path,
        workdir,
        config.schemaPaths,
        (message, suggestion) => new MigrationApplyError({ message, suggestion }),
      );
    } else if (config.migrationsEnabled) {
      const migrationsDir = path.join(workdir, "supabase", "migrations");
      const pending = yield* loadPartialMigrations(fs, path, migrationsDir, version).pipe(
        Effect.mapError((cause) => new MigrationApplyError({ message: cause.message })),
      );
      for (const migrationPath of pending) {
        yield* output.raw(`Applying migration ${path.basename(migrationPath)}...\n`, "stderr");
        yield* applyMigrationFile(session, fs, path, migrationPath, (message, dbError) =>
          migrationApplyError(
            message,
            dbError,
            config.localDatabaseWebhooksEnabled,
            config.configFile,
          ),
        );
      }
    }
    yield* applySeedFiles(session, fs, path, workdir, config.seed);
  });
