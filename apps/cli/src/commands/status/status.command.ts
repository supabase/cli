import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Effect, Layer, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../command-internal/command-permissions/model.ts";
import { branchTarget } from "../../command-internal/branch-target.ts";
import { lazyPlatformApiFactoryLayer } from "../../auth/lazy-platform-api-factory.layer.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
  type V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { STATUS_FIELDS } from "../../command-internal/status-values.ts";
import { stringSliceFlag } from "../../command-internal/string-slice-flag.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { aqua } from "../../command-internal/colors.ts";
import { renderStatusPretty } from "../../command-internal/status-pretty.ts";
import {
  encodeEnv,
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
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

type StatusResult = Effect.Success<ReturnType<typeof status>>;
export const statusDelivery = {
  config,
  handler: status,
  output: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Null, Schema.Record(Schema.String, Schema.String)]),
  ),
  hooks: {
    onResultReady: ({ pretty }: StatusResult, { ux }: ResultReadyContext) =>
      pretty === undefined
        ? Effect.void
        : ux.writeStderr(`${aqua("supabase")} local development setup is running.\n\n`),
    onV3ResultEncode: (
      { valuesWithLinkedState: values, pretty }: StatusResult,
      { outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "env") return encodeEnv(values) + "\n";
      if (outputFlag === "json") return encodeSortedJson(values);
      if (outputFlag === "toml") return encodeToml(values) + "\n";
      if (outputFlag === "yaml") return encodeYaml(values);
      return pretty === undefined ? undefined : renderStatusPretty(pretty.values, pretty.names);
    },
  },
};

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
  withManagedHandler({
    ...statusDelivery,
    runtime: { required: Layer.empty, completion: statusRuntimeLayer },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
