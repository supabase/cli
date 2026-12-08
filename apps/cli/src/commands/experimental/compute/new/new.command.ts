import { Effect, Layer, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import {
  COMPUTE_EXPOSURES,
  COMPUTE_RUNTIMES,
  COMPUTE_SECRETS_SCOPE,
  COMPUTE_SIZES,
  parseSecretsScopeCustom,
} from "../../../../shared/compute/compute-runtimes.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { computeNew } from "./new.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { projectTargetFlags } from "../../../../command-internal/target/target-flags.ts";
import { identityStitchLayer } from "../../../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../../../command-internal/management-api-runtime.layer.ts";
import { compose, withCondition } from "../../../../command-internal/command-permissions/model.ts";
import { functionsDownload as functionsDownloadCalls } from "../../../../shared/functions/download.ts";
import { projectRefPicker } from "../../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../../telemetry/linked-project-cache.layer.ts";
import { branchResolution } from "../../../../command-internal/target/branch-resolution.ts";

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
    Flag.withDescription(
      "Controls whether secrets are available, overriding `secrets_scope` in the project config file for this deploy. Falls back to the recorded value, then all.",
    ),
    Flag.optional,
  ),
  secretsScopeCustom: Flag.String("secrets-scope:custom").pipe(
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
  ...projectTargetFlags(),
  experimentalMigrateFromFunctions: Flag.Boolean("experimental-migrate-from-functions").pipe(
    Flag.withDescription(
      "Experimental. Build the compute from the Edge Functions deployed to the linked project: downloads them into the compute's `functions` directory and records what it serves, and each function's `verify_jwt`, in `functions.json`. Scaffolds the deno runtime.",
    ),
    Flag.withDefault(false),
  ),
  function: Flag.String("function").pipe(
    Flag.atLeast(0),
    Flag.withMetavar("SLUG"),
    Flag.withDescription(
      "With `--experimental-migrate-from-functions`, migrate only this deployed function; repeat for several. The value is always a function slug, so a function deployed as `all` is selectable. Without it, a terminal asks which functions to migrate and other callers migrate them all.",
    ),
  ),
  source: Flag.String("source").pipe(
    Flag.withDescription(
      "Scaffold the compute here instead of the default compute directory, recorded as `source` in the project config file.",
    ),
    Flag.optional,
  ),
} as const;

export type ComputeNewFlags = CliCommand.Command.Config.Infer<typeof config>;

/**
 * The Management API client resolves lazily, so a plain scaffold still needs no login; only
 * `--experimental-migrate-from-functions` reaches the API.
 */
const computeNewRuntimeLayer = lazyManagementApiRuntimeLayer(["compute", "new"]).pipe(
  Layer.provide(identityStitchLayer),
);

export const computeNewCommand = Command.make("new", config).pipe(
  Command.withDescription(
    "Scaffold a compute directory from a runtime's starter files and record the choices in the project config file. Nothing is deployed. With `--experimental-migrate-from-functions`, the starter is a gateway that serves the project's downloaded Edge Functions from one instance.",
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
      command: "supabase compute new api --experimental-migrate-from-functions",
      description: "Build a compute from the Edge Functions deployed to the linked project",
    },
    {
      command: "supabase compute new hello --experimental-migrate-from-functions --function hello",
      description: "Build a compute that serves only the `hello` function",
    },
    {
      command: "supabase compute new api --source packages/api",
      description: "Scaffold the compute outside the compute directory",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: [
          "runtime",
          "size",
          "exposure",
          "secrets-scope",
          "secrets-scope:custom",
          "instances",
          "function",
          "source",
        ],
      },
      withCondition(functionsDownloadCalls, {
        flag: "experimental-migrate-from-functions",
        is: true,
      }),
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    computeNew(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(computeNewRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  Command.validate(({ secretsScope, secretsScopeCustom }) =>
    Option.isSome(secretsScope) && Option.isSome(secretsScopeCustom)
      ? Effect.fail(
          new CliError.ValidationError({
            message: "--secrets-scope and --secrets-scope:custom are mutually exclusive",
          }),
        )
      : Effect.void,
  ),
  Command.validate(({ function: functions, experimentalMigrateFromFunctions }) =>
    functions.length > 0 && !experimentalMigrateFromFunctions
      ? Effect.fail(
          new CliError.ValidationError({
            message: "--function requires --experimental-migrate-from-functions",
          }),
        )
      : Effect.void,
  ),
);
