import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../command-internal/command-permissions/model.ts";
import { branchTarget } from "../../command-internal/branch-target.ts";
import { lazyPlatformApiFactoryLayer } from "../../auth/lazy-platform-api-factory.layer.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../command-internal/output-formats.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { STATUS_FIELDS } from "../../command-internal/status-values.ts";
import { stringSliceFlag } from "../../command-internal/string-slice-flag.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { status } from "./status.handler.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { type SearchHintsInput, withSearchHints } from "../../command-internal/search-hints.ts";

// String-slice flags: each occurrence is CSV-split and accumulated across repeats,
// so `--override-name a=1,b=2` is two overrides, not one. Malformed CSV fails at parse time.
export const statusOverrideNameFlag = stringSliceFlag(
  "override-name",
  `Override specific variable names in machine-readable output, for example api.url=NEXT_PUBLIC_SUPABASE_URL. [${STATUS_FIELDS.map((field) => field.fieldKey).join(",")}]`,
);

export const statusExcludeFlag = stringSliceFlag(
  "exclude",
  "Names of containers to omit from output.",
).pipe(Flag.withHidden);

const config = {
  overrideName: statusOverrideNameFlag,
  exclude: statusExcludeFlag,
  ignoreHealthCheck: Flag.Boolean("ignore-health-check").pipe(
    Flag.withDescription("Ignore unhealthy services and exit 0"),
    Flag.withHidden,
    Flag.withDefault(false),
  ),
} as const;

export type StatusFlags = CliCommand.Command.Config.Infer<typeof config>;

// `status` avoids `managementApiRuntimeLayer` — the eager `CommandPlatformApi` stack that
// resolves a token at layer build time and fails outright without one — because its only
// Management API call is the lazy best-effort branch lookup below.
const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

const statusRuntimeLayer = Layer.mergeAll(
  cliSettings,
  lazyPlatformApiFactoryLayer,
  identityStitchLayer,
  telemetryStateLayer,
  machineErrorContextLayer,
  commandRuntimeLayer(["status"]),
);

/** Shared with the stack backend's top-level `status` alias. */
export const statusSearchHints = {
  intents: [
    "get local api url, anon key and database url",
    "check whether the local stack is running",
    "print local connection details and keys",
  ],
  keywords: ["urls", "keys", "running", "anon key"],
} satisfies SearchHintsInput;

export const statusCommand = Command.make("status", config).pipe(
  withSearchHints(statusSearchHints),
  withSidebar({ category: "general", title: "Retrieve container status" }),
  Command.withDescription("Show status of local Supabase containers."),
  Command.withShortDescription("Show status of local Supabase containers"),
  Command.withExamples([
    {
      command: "supabase status",
      description: "Show local Supabase status",
    },
    {
      command: "supabase status --output-format json",
      description: "Output status as JSON",
    },
    {
      command: "supabase status -o env --override-name api.url=NEXT_PUBLIC_SUPABASE_URL",
      description: "Output env vars with custom variable names",
    },
  ]),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["override-name", "exclude", "ignore-health-check"] },
      withContext(
        branchTarget,
        "the linked project ref (SUPABASE_PROJECT_ID or supabase/.temp/project-ref) differs from the parent ref in supabase/.temp/linked-project.json, and an access token resolves",
      ),
    ),
  ),
  Command.withHandler((flags) =>
    status(flags).pipe(
      withCommandTelemetry({
        flags,
        outputFormats: RESOURCE_OUTPUT_FORMATS,
      }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(statusRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
