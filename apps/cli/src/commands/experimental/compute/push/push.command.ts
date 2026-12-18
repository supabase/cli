import { Argument, CliError, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  withCondition,
  withContext,
} from "../../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../../telemetry/linked-project-cache.layer.ts";
import { computeRead } from "../../../../shared/compute/compute-api.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import {
  COMPUTE_EXPOSURES,
  COMPUTE_SECRETS_SCOPE,
  parseSecretsScopeCustom,
} from "../../../../shared/compute/compute-runtimes.ts";
import { managementApiRuntimeLayer } from "../../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { computePush } from "./push.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { branchResolution } from "../../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../../command-internal/target/target-flags.ts";
import { Effect, Option } from "effect";
import { withFlagSearchHints, withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  names: Argument.String("name").pipe(
    Argument.withDescription("Compute to deploy. Deploys every compute in the project if omitted."),
    Argument.variadic(),
  ),
  instances: Flag.Int("instances").pipe(
    // Bounded at the parser: left unchecked, a negative value reached the deploy
    // endpoint after the build context was already packaged and uploaded.
    Flag.filter(
      (instances) => instances >= 0,
      (instances) => `--instances ${instances} is negative; pass zero or more.`,
    ),
    Flag.withDescription(
      "Number of instances to run, overriding `instances` in the project config file for this deploy. Falls back to the recorded value, then 1.",
    ),
    Flag.optional,
  ),
  exposure: Flag.Literals("exposure", COMPUTE_EXPOSURES).pipe(
    // A closed set at the parser, the way `new --runtime` and `new --size` are:
    // the accepted values get listed in the refusal, and nothing unrecognized
    // reaches the deploy endpoint after a build context has been uploaded.
    // `[compute.<name>] exposure` stays a plain string, so a value the API
    // grows before this CLI does can still be recorded there.
    Flag.withDescription(
      "Whether the compute is reachable from the internet, overriding `exposure` in the project config file for this deploy. Falls back to the recorded value, then public.",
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
  noWait: Flag.Boolean("no-wait").pipe(
    // The deploy POST returns once the platform accepts the spec and context; the
    // server-side build that follows can run for minutes. Waiting stays the
    // default so a plain push reports the build's verdict; `--no-wait` opts out
    // for callers that only need the deploy accepted.
    Flag.withDescription(
      "Return once the deploy is accepted, without waiting for the server-side build to finish.",
    ),
    Flag.withDefault(false),
  ),
  legacySourceTreeBundling: Flag.Boolean("legacy-source-tree-bundling").pipe(
    Flag.withDescription(
      "Also upload the files the entry's imports reach outside the source directory, found the way `supabase functions deploy` finds them. This flag requires the `functions` runtime and enables `legacy_source_tree_bundling` for this push.",
    ),
    Flag.withDefault(false),
  ),
  ...projectTargetFlags(),
} as const;

export type ComputePushFlags = CliCommand.Command.Config.Infer<typeof config>;

export const computePushCommand = Command.make("push", config).pipe(
  withSearchHints({
    intents: [
      "build my container and ship it to the project",
      "redeploy compute with more instances",
      "deploy a compute with no public URL",
    ],
    keywords: ["build", "container", "instances", "ship"],
  }),
  Command.withAlias("deploy"),
  Command.withDescription(
    "Build and deploy compute into the linked Supabase project. Reads each compute's runtime, size, exposure and source directory from the project config file.",
  ),
  Command.withShortDescription("Build and deploy compute"),
  Command.withExamples([
    {
      command: "supabase compute push",
      description: "Deploy every compute in the project",
    },
    {
      command: "supabase compute push api",
      description: "Deploy a single compute",
    },
    {
      command: "supabase compute push api web",
      description: "Deploy several compute by name",
    },
    {
      command: "supabase compute push api --exposure private",
      description: "Deploy without an internet-facing URL",
    },
    {
      command: "supabase compute push api --no-wait",
      description: "Deploy without blocking on the build",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          { operationId: "v2-create-compute-instance-upload", kind: "required" },
          { operationId: "v2-deploy-a-compute-instance", kind: "required" },
        ],
        noApiEffectFlags: [
          "instances",
          "exposure",
          "secrets-scope",
          "secrets-scope:custom",
          "legacy-source-tree-bundling",
        ],
      },
      withContext(
        withCondition(computeRead, { flag: "no-wait", is: false }),
        "the deploy response reports the build as still building",
      ),
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    computePush(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(managementApiRuntimeLayer(["compute", "push"])),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "no" }),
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
