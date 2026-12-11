import { Effect, Layer, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../../command-internal/command-permissions/model.ts";
import { identityStitchLayer } from "../../../../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../../../../command-internal/management-api-runtime.layer.ts";
import { branchResolution } from "../../../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../../config/cli-config-values.layer.ts";
import { projectRefPicker } from "../../../../../config/project-ref.layer.ts";
import {
  COMPUTE_EXPOSURES,
  COMPUTE_SECRETS_SCOPE,
  COMPUTE_SIZES,
  parseSecretsScopeCustom,
} from "../../../../../shared/compute/compute-runtimes.ts";
import { functionsDownload as functionsDownloadCalls } from "../../../../../shared/functions/download.ts";
import { withJsonErrorHandling } from "../../../../../shared/output/json-error-handling.ts";
import { linkedProjectCache } from "../../../../../telemetry/linked-project-cache.layer.ts";
import { withCommandTelemetry } from "../../../../../telemetry/command-telemetry.ts";
import { computeFunctionsNew } from "./new.handler.ts";

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription(
      "Compute name. Doubles as its directory, and its hostname. Prompted when omitted.",
    ),
    Argument.optional,
  ),
  function: Flag.String("function").pipe(
    Flag.atLeast(0),
    Flag.withMetavar("SLUG"),
    Flag.withDescription(
      "Migrate only this deployed function; repeat for several. The value is always a function slug, so a function deployed as `all` is selectable. Without it, a terminal asks which functions to migrate and other callers migrate them all.",
    ),
  ),
  each: Flag.Boolean("each").pipe(
    Flag.withDescription(
      "Create one compute per selected function, each named after its function's slug, instead of one compute for all of them. Takes no compute name, and each compute serves its function at `/`. Every name and directory is checked before anything is written.",
    ),
    Flag.withDefault(false),
  ),
  size: Flag.Literals("size", COMPUTE_SIZES).pipe(
    Flag.withDescription(
      "Instance size to record in the project config file. Prompted when omitted.",
    ),
    Flag.optional,
  ),
  exposure: Flag.Literals("exposure", COMPUTE_EXPOSURES).pipe(
    Flag.withDescription(
      "Whether the compute is reachable from the internet, recorded as `exposure` in the project config file. Defaults to public, since functions are HTTP endpoints.",
    ),
    Flag.optional,
  ),
  secretsScope: Flag.Literals("secrets-scope", COMPUTE_SECRETS_SCOPE).pipe(
    Flag.withDescription(
      "Which secrets the compute can read, recorded as `secrets_scope` in the project config file. Functions need the SUPABASE_* secrets, which `all` and `supabase` carry. Prompted when omitted.",
    ),
    Flag.optional,
  ),
  secretsScopeCustom: Flag.String("secrets-scope:custom").pipe(
    Flag.map(parseSecretsScopeCustom),
    Flag.withMetavar("SECRET_NAMES"),
    Flag.withDescription(
      "Controls whether secrets are available, overriding `secrets_scope` with a comma separated list of allowed secret names. Include the SUPABASE_* secrets the functions read.",
    ),
    Flag.filter(
      (secretNames) => secretNames != undefined && secretNames.length > 0,
      () => "Must contain at least one secret name.",
    ),
    Flag.optional,
  ),
  instances: Flag.Int("instances").pipe(
    Flag.filter(
      (instances) => instances >= 0,
      (instances) => `--instances ${instances} is negative; pass zero or more.`,
    ),
    Flag.withDescription(
      "Number of instances to record in the project config file. Recorded only when it differs from the default of 1.",
    ),
    Flag.optional,
  ),
  ...projectTargetFlags(),
} as const;

export type ComputeFunctionsNewFlags = CliCommand.Command.Config.Infer<typeof config>;

const computeFunctionsNewRuntimeLayer = lazyManagementApiRuntimeLayer([
  "compute",
  "functions",
  "new",
]).pipe(Layer.provide(identityStitchLayer));

export const computeFunctionsNewCommand = Command.make("new", config).pipe(
  Command.withDescription(
    "Build a compute from the Edge Functions deployed to the linked project. Downloads the chosen functions into the compute's `functions` directory, records what is served, and each function's `verify_jwt`, in `functions.json`, and scaffolds a gateway that serves them from one instance. Nothing is deployed.",
  ),
  Command.withShortDescription("Create a compute from deployed Edge Functions"),
  Command.withExamples([
    {
      command: "supabase compute functions new api",
      description: "Pick which deployed functions the `api` compute serves",
    },
    {
      command: "supabase compute functions new hello --function hello",
      description: "Build a compute that serves only the `hello` function",
    },
    {
      command: "supabase compute functions new --each --function hello --function webhook",
      description: "Create a `hello` compute and a `webhook` compute, one function each",
    },
    {
      command: "supabase compute functions new api --function hello --function webhook",
      description: "Build a compute that serves the `hello` and `webhook` functions",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: [
          "size",
          "exposure",
          "secrets-scope",
          "secrets-scope:custom",
          "instances",
          "each",
          "function",
        ],
      },
      functionsDownloadCalls,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    computeFunctionsNew(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(computeFunctionsNewRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  Command.validate(({ each, name }) =>
    each && Option.isSome(name)
      ? Effect.fail(
          new CliError.ValidationError({
            message: "--each names every compute after its function, so it takes no compute name",
          }),
        )
      : Effect.void,
  ),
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
