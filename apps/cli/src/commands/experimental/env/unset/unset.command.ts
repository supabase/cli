import { Schema } from "effect";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../command-internal/command-permissions/model.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../../command-internal/command-executor.ts";
import { sanitizeInlineName } from "../../../../command-internal/http-errors.ts";
import { managementApiRuntime } from "../../../../command-internal/management-api-runtime.layer.ts";
import { withOutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../../../command-internal/output-formats.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";
import { parentScopedProjectRef } from "../../../../command-internal/target/parent-scoped-project-ref.ts";
import { projectTargetFlags } from "../../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { projectRefPicker } from "../../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../../telemetry/linked-project-cache.layer.ts";
import { ENVIRONMENT_NAMES, environmentFlag } from "../env-environment.ts";
import { EnvUnsetOutputFlagUnsupportedError } from "../env.errors.ts";
import { envUnset, resolveEnvUnsetProject } from "./unset.handler.ts";

const config = {
  ...projectTargetFlags({ parent: true }),
  name: Argument.String("NAME").pipe(
    Argument.withDescription("Name of the secret or variable to unset."),
  ),
  environment: environmentFlag("to unset it from"),
} as const;

export type EnvUnsetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const envUnsetDeclaration = {
  config,
  output: Schema.Struct({
    project_ref: Schema.String,
    environment: Schema.Literals(ENVIRONMENT_NAMES),
    name: Schema.String,
    kind: Schema.Literals(["secret", "variable"]),
    message: Schema.Literal("Finished supabase env unset."),
  }),
  resolveProject: resolveEnvUnsetProject,
  handler: envUnset,
  hooks: {
    onResultReady: (
      { output }: { output: { kind: string; name: string; environment: string } },
      { ux }: ResultReadyContext,
    ) =>
      ux.writeStdoutLine(
        () =>
          `Unset ${output.kind} ${sanitizeInlineName(output.name)} on the ${output.environment} environment. Branches that use it lose the value on their next deploy.`,
      ),
  },
};

export const envUnsetCommand = Command.make("unset", config).pipe(
  withSearchHints({
    intents: [
      "remove a secret from my production environment",
      "delete a variable that preview branches no longer need",
      "stop branches from receiving a value",
    ],
    keywords: ["delete env var", "remove secret", "branching"],
  }),
  Command.withDescription(
    "Unset a secret or variable on an environment of the linked project. The name is looked up first, so the command works for both kinds. Branches that use the environment lose the value on their next deploy.",
  ),
  Command.withShortDescription("Unset a secret or variable on an environment"),
  Command.withExamples([
    {
      command: "supabase env unset STRIPE_SECRET_KEY --environment development",
      description: "Unset a secret, after confirming",
    },
    {
      command: "supabase env unset SITE_URL --environment production --yes",
      description: "Unset a variable in a script or CI",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          { operationId: "v2-list-environment-secrets", kind: "required" },
          { operationId: "v2-list-environment-variables", kind: "required" },
          {
            operationId: "v2-delete-environment-secret",
            kind: "required",
            context: "when the name is a secret",
          },
          {
            operationId: "v2-delete-environment-variable",
            kind: "required",
            context: "when the name is a variable",
          },
        ],
        noApiEffectFlags: ["environment"],
      },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({ ...envUnsetDeclaration, runtime: managementApiRuntime(["env", "unset"]) }),
  withOutputFlagPolicy({
    unsupported: () =>
      new EnvUnsetOutputFlagUnsupportedError({
        message: unsupportedOutputFlagMessage("env unset"),
      }),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
