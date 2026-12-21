import { Effect, Layer, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import {
  COMPUTE_EXPOSURES,
  COMPUTE_RUNTIMES,
  COMPUTE_SECRETS_SCOPE,
  COMPUTE_SIZES,
  parseSecretsScopeCustom,
} from "../../../../shared/compute/compute-runtimes.ts";
import { commandSettingsLayer } from "../../../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../../../command-internal/debug-logger.layer.ts";
import { telemetryStateLayer } from "../../../../telemetry/telemetry-state.layer.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { computeNew } from "./new.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withFlagSearchHints, withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription(
      "Compute name. Doubles as its directory, and its hostname. Prompted when omitted.",
    ),
    Argument.optional,
  ),
  runtime: Flag.Literals("runtime", COMPUTE_RUNTIMES).pipe(
    Flag.withDescription(
      "Runtime to scaffold and record in the project config file. Prompted when omitted.",
    ),
    Flag.optional,
  ),
  size: Flag.Literals("size", COMPUTE_SIZES).pipe(
    Flag.withDescription(
      "Instance size to record in the project config file. Each size implies its own vCPU count, so there is no separate --cpu. Prompted when omitted.",
    ),
    Flag.optional,
  ),
  exposure: Flag.Literals("exposure", COMPUTE_EXPOSURES).pipe(
    Flag.withDescription(
      "Whether the compute is reachable from the internet, recorded as `exposure` in the project config file. Prompted when omitted.",
    ),
    Flag.optional,
  ),
  secretsScope: Flag.Literals("secrets-scope", COMPUTE_SECRETS_SCOPE).pipe(
    withFlagSearchHints({
      intents: ["limit which secrets my compute app can read", "hide secrets from a compute"],
    }),
    Flag.withDescription(
      "Controls whether secrets are available, overriding `secrets_scope` in the project config file for this deploy. Falls back to the recorded value, then all.",
    ),
    Flag.optional,
  ),
  secretsScopeCustom: Flag.String("secrets-scope:custom").pipe(
    withFlagSearchHints({
      intents: ["let my compute app read only the secrets I name"],
      keywords: ["allowlist", "secret names"],
    }),
    Flag.map(parseSecretsScopeCustom),
    Flag.withMetavar("SECRET_NAMES"),
    Flag.withDescription(
      "Controls whether secrets are available, overriding `secrets_scope` with a comma separated list of allowed secret names. Falls back to the recorded value, then all.",
    ),
    Flag.filter(
      (secretNames) => secretNames != undefined && secretNames.length > 0,
      () => "Must contain at least one secret name.",
    ),
    Flag.optional,
  ),
  instances: Flag.Int("instances").pipe(
    // Bounded at the parser, the same way `push --instances` and the config
    // schema's own `instances` are.
    Flag.filter(
      (instances) => instances >= 0,
      (instances) => `--instances ${instances} is negative; pass zero or more.`,
    ),
    Flag.withDescription(
      "Number of instances to record in the project config file. Not prompted for, and recorded only when it differs from the default of 1.",
    ),
    Flag.optional,
  ),
  source: Flag.String("source").pipe(
    Flag.withDescription(
      "Scaffold the compute here instead of the default compute directory, recorded as `source` in the project config file.",
    ),
    Flag.optional,
  ),
} as const;

export type ComputeNewFlags = CliCommand.Command.Config.Infer<typeof config>;

const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

/** Local-disk only: no Management API, so no platform stack is built. */
const computeNewRuntimeLayer = Layer.mergeAll(
  cliSettings,
  telemetryStateLayer,
  commandRuntimeLayer(["compute", "new"]),
);

export const computeNewCommand = Command.make("new", config).pipe(
  withSearchHints({
    intents: [
      "create a new compute app from a starter template",
      "pick runtime, size and exposure for a new compute",
      "create a compute directory with a Dockerfile, Node or Deno",
    ],
    keywords: ["scaffold", "starter", "runtime", "dockerfile"],
  }),
  Command.withDescription(
    "Scaffold a compute directory from a runtime's starter files and record the choices in the project config file. Nothing is deployed.",
  ),
  Command.withShortDescription("Scaffold a compute locally"),
  Command.withExamples([
    {
      command: "supabase compute new",
      description: "Prompt for the name, then for runtime, size and exposure",
    },
    {
      command: "supabase compute new api",
      description: "Scaffold supabase/compute/api, prompting for runtime, size and exposure",
    },
    {
      command: "supabase compute new api --runtime node",
      description: "Scaffold supabase/compute/api on the node runtime",
    },
    {
      command: "supabase compute new api --exposure private",
      description: "Scaffold a compute with no internet-facing URL",
    },
    {
      command: "supabase compute new api --instances 3",
      description: "Scaffold a compute that deploys at three instances",
    },
    {
      command: "supabase compute new api --source packages/api",
      description: "Scaffold the compute outside the compute directory",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "runtime",
      "size",
      "exposure",
      "secrets-scope",
      "secrets-scope:custom",
      "instances",
      "source",
    ],
  }),
  Command.withHandler((flags) =>
    computeNew(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(computeNewRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
  Command.validate(({ secretsScope, secretsScopeCustom }) =>
    Option.isSome(secretsScope) && Option.isSome(secretsScopeCustom)
      ? Effect.fail(
          new CliError.ValidationError({
            message: "--secrets-scope and --secrets-scope:custom are mutually exclusive",
          }),
        )
      : Effect.void,
  ),
);
