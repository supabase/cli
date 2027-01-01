import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../command-internal/command-permissions/model.ts";
import { projectApiKeys } from "../../command-internal/get-api-keys.ts";
import { dbConfigNamedProject } from "../../command-internal/db-config.layer.ts";
import { linkServices } from "../../command-internal/link-services-core.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { organizationPicker } from "../../command-internal/organization-picker.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { cliConfigProviderLayer } from "../../shared/config/cli-config-provider.layer.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { bootstrapRuntimeLayer } from "./bootstrap.layers.ts";
import { bootstrap } from "./bootstrap.handler.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../command-internal/target/target-flags.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

const config = {
  template: Argument.String("template").pipe(
    Argument.withDescription("Name of the starter template to bootstrap from."),
    Argument.optional,
  ),
  templateSha: Flag.String("template-sha").pipe(
    Flag.withDescription("Require the hosted template source to match this full Git commit SHA."),
    Flag.optional,
  ),
  newProject: Flag.Boolean("new-project").pipe(
    Flag.withDescription("Create a new project for a hosted template."),
    Flag.withDefault(false),
  ),
  ...projectTargetFlags(),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description: "Password to your remote Postgres database.",
  }),
} as const;

export type BootstrapFlags = CliCommand.Command.Config.Infer<typeof config>;

export const bootstrapCommand = Command.make("bootstrap", config).pipe(
  withSearchHints({
    intents: [
      "start a new project from an example app template",
      "quickstart a new project from an example app",
      "clone a starter and set it up end to end",
    ],
    keywords: ["starter", "template", "quickstart", "scaffold"],
  }),
  withSidebar({ category: "general", title: "Launch a quick start template" }),
  Command.withDescription("Bootstrap a Supabase project from a starter template."),
  Command.withShortDescription("Bootstrap a Supabase project from a starter template"),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-list-all-projects",
            kind: "required",
            context: "selecting an eligible project for a hosted template",
          },
          {
            operationId: "v2-list-all-compute-instances",
            kind: "required",
            context: "checking hosted template project eligibility",
          },
          {
            operationId: "v2-create-compute-instance-upload",
            kind: "required",
            context: "deploying a hosted template",
          },
          {
            operationId: "v2-deploy-a-compute-instance",
            kind: "required",
            context: "deploying a hosted template",
          },
          {
            operationId: "v2-get-a-compute-instance",
            kind: "required",
            context: "waiting for a hosted template build",
          },
          {
            operationId: "v1-list-all-secrets",
            kind: "required",
            context: "the hosted template declares custom names in compute.secrets_scope",
          },
          {
            operationId: "v1-bulk-create-secrets",
            kind: "required",
            context:
              "the hosted template requires missing project secrets and the user confirms provisioning",
          },
          { operationId: "v1-create-a-project", kind: "required" },
          { operationId: "v1-get-services-health", kind: "required" },
          {
            operationId: "v1-get-pooler-config",
            kind: "required",
            context:
              "the new project's direct database host is unreachable (IPv4-only network): the migration push connects through the pooler URL this call saves, and without it fails",
          },
        ],
        noApiEffectFlags: ["password", "new-project", "template-sha"],
      },
      withContext(dbConfigNamedProject, "applying hosted template migrations"),
      organizationPicker,
      projectRefPicker,
      branchResolution,
      projectApiKeys,
      linkServices,
      linkedProjectCache,
    ),
  ),
  Command.withHandler((flags) =>
    bootstrap(flags).pipe(
      withCommandTelemetry({ flags, aliasConfig: config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(bootstrapRuntimeLayer.pipe(Layer.provideMerge(cliConfigProviderLayer))),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "account", consent: "yes" }),
  withImpact("destructive"),
);
