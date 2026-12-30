import { Effect, Layer } from "effect";

import { httpClientLayer } from "../../auth/http-debug.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { isMachineResourceFormat } from "../../shared/output/resource-format.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { dbConfigLayer } from "../../command-internal/db-config.layer.ts";
import { dbConnectionLayer } from "../../command-internal/db-connection.sql-pg.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { dockerRunLayer } from "../../command-internal/docker-run.layer.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../command-internal/management-api-runtime.layer.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { stackApiLayer } from "../../command-internal/stack-api.ts";
import { bundledPostgresClientLayer } from "../../command-internal/bundled-postgres-client.ts";
import { stackCatalogSetupLayer } from "../../command-internal/stack-catalog-setup.ts";

const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

/** Keeps stdin scoped to file creation and completion services available for result delivery. */
export const migrationNewRuntime = {
  required: stdinLayer,
  completion: Layer.mergeAll(
    cliSettings,
    telemetryStateLayer,
    commandRuntimeLayer(["migration", "new"]),
    // Local file creation never resolves a linked project, so completion has no ref to cache.
    Layer.succeed(LinkedProjectCache, { cache: () => Effect.void }),
  ),
};

const dbConfig = dbConfigLayer.pipe(
  Layer.provide(cliSettings),
  Layer.provide(dbConnectionLayer),
  Layer.provide(debugLoggerLayer),
  Layer.provide(identityStitchLayer),
);

/**
 * Database services shared by managed migration commands.
 *
 * `identityStitchLayer` is provided by the same reference to `dbConfig` and the
 * linked resolver so Effect memoizes one shared identity-stitch attempt.
 */
const migrationDbCompletion = (commandPath: ReadonlyArray<string>) =>
  Layer.mergeAll(
    dbConfig,
    dbConnectionLayer,
    cliSettings,
    identityStitchLayer,
    telemetryStateLayer,
    lazyManagementApiRuntimeLayer(commandPath).pipe(Layer.provide(identityStitchLayer)),
    commandRuntimeLayer(commandPath),
  );

const migrationProjectCompletion = (commandPath: ReadonlyArray<string>) =>
  commandProjectLayer.pipe(Layer.provideMerge(migrationDbCompletion(commandPath)));

export const migrationDbRuntime = (commandPath: ReadonlyArray<string>) => ({
  required: stdinLayer,
  completion: migrationProjectCompletion(commandPath),
});

// With a machine -o flag, fetch historically omitted the target from --output-format errors.
export const migrationFetchRuntime = {
  required: Layer.merge(
    stdinLayer,
    Layer.unwrap(
      Effect.map(OutputFlag, (flag) =>
        isMachineResourceFormat(flag) ? Layer.fresh(machineErrorContextLayer) : Layer.empty,
      ),
    ),
  ),
  completion: migrationProjectCompletion(["migration", "fetch"]),
};

const httpClient = httpClientLayer.pipe(Layer.provide(debugLoggerLayer));

/** Shadow tooling stays scoped to squash; database and accounting services remain for completion. */
export const migrationSquashRuntime = {
  required: Layer.mergeAll(
    stdinLayer,
    dockerRunLayer,
    httpClient,
    debugLoggerLayer,
    stackApiLayer,
    bundledPostgresClientLayer.pipe(Layer.provide(dockerRunLayer)),
    stackCatalogSetupLayer,
  ),
  completion: migrationProjectCompletion(["migration", "squash"]),
};
