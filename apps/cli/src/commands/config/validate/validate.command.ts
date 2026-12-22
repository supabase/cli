import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { configFlagValidation, configHooks, configOutput } from "../config.delivery.ts";
import type * as CliCommand from "effect/cli/Command";
import { Layer } from "effect";
import { Command, Flag } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { commandSettingsLayer } from "../../../config/command-settings.layer.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { configValidate } from "./validate.handler.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  resolveEnv: Flag.Boolean("resolve-env").pipe(
    Flag.withDescription(
      "Read the shell and .env files, and check the values env() references supply. Without it, env() values are left unchecked.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type ConfigValidateFlags = CliCommand.Command.Config.Infer<typeof config>;

const configValidateRuntimeLayer = Layer.mergeAll(
  commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer)),
  telemetryStateLayer,
  commandRuntimeLayer(["config", "validate"]),
);

export const configValidateDelivery = {
  config,
  handler: configValidate,
  output: configOutput.validate,
  hooks: configHooks,
};

export const configValidateCommand = Command.make("validate", config).pipe(
  withSearchHints({
    intents: [
      "check config file for mistakes",
      "check config.toml for unknown or invalid keys",
      "verify config syntax",
    ],
    keywords: ["syntax", "typo"],
  }),
  Command.withDescription(
    "Checks the project config file for syntax errors, unknown and removed keys, invalid values and failed validations, and reports every problem with its line. Reads the shell and .env files only with --resolve-env. Never modifies files or contacts the Supabase API. Exits 1 when any error is found.",
  ),
  Command.withShortDescription("Validate the project config file"),
  Command.withExamples([
    {
      command: "supabase config validate",
      description: "Validate supabase/config.toml, config.json or config.jsonc",
    },
    {
      command: "supabase config validate --workdir path/to/project",
      description: "Validate the config of another project directory",
    },
    {
      command: "supabase config validate --output-format json",
      description: "Print the report as JSON for scripts and agents",
    },
    {
      command: "supabase config validate --resolve-env",
      description: "Also check the values that env() references take from the shell and .env files",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["resolve-env"] }),
  withManagedHandler({
    ...configValidateDelivery,
    runtime: { required: Layer.empty, completion: configValidateRuntimeLayer },
  }),
  Command.provide(configFlagValidation, { local: true }),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
