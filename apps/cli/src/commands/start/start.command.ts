import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Effect, Layer, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../command-internal/command-executor.ts";
import { renderStatusPretty } from "../../command-internal/status-pretty.ts";
import { aqua } from "../../command-internal/colors.ts";
import { commandCredentialsLayer } from "../../auth/command-credentials.layer.ts";
import { commandPlatformApiFactoryLayer } from "../../auth/command-platform-api-factory.layer.ts";
import { httpClientLayer } from "../../auth/http-debug.layer.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { dbConnectionLayer } from "../../command-internal/db-connection.sql-pg.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { dockerRunLayer } from "../../command-internal/docker-run.layer.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { stackApiLayer } from "../../command-internal/stack-api.ts";
import { stringSliceFlag } from "../../command-internal/string-slice-flag.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { startCompletedMessage, startSecurityNotice } from "./start.format.ts";
import { START_EXCLUDABLE_KEYS } from "./start.exclude.ts";
import { start } from "./start.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { noStackSelectorFlags } from "../../command-internal/stack-target.ts";
import { type SearchHintsInput, withSearchHints } from "../../command-internal/search-hints.ts";

/**
 * A string-slice flag: CSV-splits each occurrence (`--exclude gotrue,realtime` -> two
 * values) and accumulates across repeats, matching `status`'s own `--exclude` handling.
 */
export const startExcludeFlag = stringSliceFlag(
  "exclude",
  `Names of containers to not start. [${START_EXCLUDABLE_KEYS.join(",")}]`,
  { alias: "x" },
);

const config = {
  exclude: startExcludeFlag,
  ignoreHealthCheck: Flag.Boolean("ignore-health-check").pipe(
    Flag.withDescription("Ignore unhealthy services and exit 0"),
    Flag.withDefault(false),
  ),
  preview: Flag.Boolean("preview").pipe(
    Flag.withDescription("Connect to feature preview branch"),
    Flag.withDefault(false),
    Flag.withHidden,
  ),
} as const;

export type StartFlags = CliCommand.Command.Config.Infer<typeof config>;

// `start` talks directly to Docker and makes no Management API calls, so it composes its own
// runtime instead of `managementApiRuntimeLayer`. `httpClientLayer` is included explicitly
// because the root runtime doesn't supply `HttpClient.HttpClient`;
// `dockerRunLayer`/`dbConnectionLayer` back the fresh-volume database setup (one-shot migrate
// jobs plus direct-connection schema SQL).
const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));
const httpClient = httpClientLayer.pipe(Layer.provide(debugLoggerLayer));
const credentials = commandCredentialsLayer.pipe(
  Layer.provide(cliSettings),
  Layer.provide(debugLoggerLayer),
);

// Exposed because the shared `resolveStorageCredentials` statically requires the (lazy)
// Management-API factory for its hosted branch, even though `start` always passes
// `projectRef: ""` and never reaches it. Mirrors `db reset`'s wiring; laziness keeps the
// local path from ever resolving an access token.
const platformApiFactory = commandPlatformApiFactoryLayer.pipe(
  Layer.provide(credentials),
  Layer.provide(cliSettings),
  Layer.provide(debugLoggerLayer),
  Layer.provide(identityStitchLayer),
);

const startRuntimeLayer = Layer.mergeAll(
  cliSettings,
  debugLoggerLayer,
  telemetryStateLayer,
  commandRuntimeLayer(["start"]),
  dockerRunLayer,
  dbConnectionLayer,
  httpClient,
  platformApiFactory,
  // Shared bucket seeding requires StackApi even when legacy routing is selected.
  stackApiLayer,
  // `stdinLayer` satisfies `promptYesNo`'s `Stdin` requirement (seed-buckets runs with
  // `promptless`), so `start` never reads a piped line at runtime — type requirements only.
  stdinLayer,
);

/** Shared with the stack backend's top-level `start` alias. */
export const startSearchHints = {
  intents: [
    "boot the local development stack",
    "spin up local postgres, auth, storage and studio",
    "launch docker containers for local dev",
  ],
  keywords: ["docker", "localhost"],
} satisfies SearchHintsInput;

export const startDelivery = {
  config,
  handler: start,
  output: Schema.Record(Schema.String, Schema.String),
  hooks: {
    onResultReady: (result: Effect.Success<ReturnType<typeof start>>, { ux }: ResultReadyContext) =>
      Effect.gen(function* () {
        const textOnly = { suppressInMachineMode: true };
        yield* ux.writeStderr(
          () =>
            result.alreadyRunning
              ? `${aqua("supabase")} local development setup is running.\n\n`
              : startCompletedMessage(),
          textOnly,
        );
        yield* ux.writeStdout(() => renderStatusPretty(result.output, result.names));
        if (!result.alreadyRunning) yield* ux.writeStderr(startSecurityNotice, textOnly);
        if (result.nudge !== undefined) {
          yield* ux.writeStderrLine(result.nudge.message, textOnly);
          yield* result.nudge.markShown;
        }
      }),
  },
};

export const startCommand = Command.make("start", config).pipe(
  withSearchHints(startSearchHints),
  withSidebar({ category: "general" }),
  Command.withDescription("Start containers for Supabase local development."),
  Command.withShortDescription("Start local Supabase stack"),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["exclude", "ignore-health-check", "preview"],
  }),
  withManagedHandler({
    ...startDelivery,
    runtime: { required: Layer.empty, completion: startRuntimeLayer },
  }),
  Command.provide(noStackSelectorFlags),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
