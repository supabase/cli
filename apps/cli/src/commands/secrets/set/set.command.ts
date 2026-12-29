import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import type * as CliCommand from "effect/cli/Command";
import { Argument, Command, Flag } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { Schema } from "effect";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { secretsSet } from "./set.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  envFile: Flag.String("env-file").pipe(
    Flag.withDescription("Read secrets from a .env file."),
    Flag.optional,
  ),
  secrets: Argument.String("NAME=VALUE").pipe(
    Argument.withDescription("Secret name=value pairs to set."),
    Argument.variadic(),
  ),
} as const;

export type SecretsSetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const secretsSetDeclaration = {
  config,
  output: Schema.Struct({
    project_ref: Schema.String,
    count: Schema.Finite,
    message: Schema.String,
  }),
  handler: secretsSet,
  resolveProject: (flags: SecretsSetFlags) => resolveProjectTarget(flags),
  hooks: {
    onResultReady: ({ output }: { output: { message: string } }, { ux }: ResultReadyContext) =>
      ux.writeStdoutLine(output.message),
  },
};

export const secretsSetCommand = Command.make("set", config).pipe(
  withSearchHints({
    intents: [
      "add a secret my edge functions can read",
      "load environment variables from a .env file into my project",
      "store a credential as NAME=VALUE for my functions",
    ],
    keywords: ["env", "dotenv"],
  }),
  withSidebar({ title: "Set a secret" }),
  Command.withDescription("Set a secret(s) to the linked Supabase project."),
  Command.withShortDescription("Set a secret(s) on Supabase"),
  Command.withExamples([
    {
      command: "supabase secrets set MY_SECRET=myvalue",
      description: "Set a secret by name and value",
    },
    {
      command: "supabase secrets set --env-file .env",
      description: "Set secrets from a .env file",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-bulk-create-secrets", kind: "required" }],
        noApiEffectFlags: ["env-file"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...secretsSetDeclaration,
    runtime: managementApiRuntime(["secrets", "set"]),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
