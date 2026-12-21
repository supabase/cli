import { Layer } from "effect";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { configOutput } from "../config.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../../command-internal/command-permissions/model.ts";
import { branchTarget } from "../../../command-internal/branch-target.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { configPush } from "./push.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type ConfigPushFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["config", "push"]);
export const configPushDelivery = { config, handler: configPush, output: configOutput.push };

export const configPushCommand = Command.make("push", config).pipe(
  withSearchHints({
    intents: [
      "apply local config.toml to hosted project",
      "deploy auth, api and storage settings from config file",
      "update remote project settings from code",
    ],
    keywords: ["apply settings", "deploy config"],
  }),
  withSidebar({ title: "Push config from a local file" }),
  Command.withDescription(
    "Pushes the properties your local config file declares to the linked project or one of its branches. Properties the file does not declare are left unchanged; run `supabase config diff` to preview. Shows the exact diff for every changed resource, then asks once before anything is written (the default answer is no). Piped answers are not read: non-interactive and JSON runs need --yes or a SUPABASE_YES set in the shell. Run `supabase config diff` first to review the changes.",
  ),
  Command.withShortDescription("Push local config to linked project"),
  Command.withExamples([
    {
      command: "supabase config push",
      description: "Push local config to the linked project",
    },
    {
      command: "supabase config push --remote=abcdefghijklmnopqrst",
      description: "Push local config to a specific project",
    },
    {
      command: "supabase config push --remote=staging",
      description: "Push local config to the 'staging' branch",
    },
  ]),
  withPermissions(
    compose(
      branchResolution,
      projectRefPicker,
      {
        operations: [
          {
            operationId: "v1-get-project",
            kind: "best-effort",
            context: "--remote is absent, bare or a 20-letter project ref (the branch probe)",
          },
          { operationId: "v1-list-project-addons", kind: "required" },
          { operationId: "v2-get-project-config", kind: "required" },
          {
            operationId: "v1-update-postgrest-service-config",
            kind: "required",
            context: "the config file's api settings differ from the remote's",
          },
          {
            operationId: "v1-patch-postgres-config",
            kind: "required",
            context: "the config file's db.settings differ from the remote's",
          },
          {
            operationId: "v1-update-network-restrictions",
            kind: "required",
            context:
              "the config file sets db.network_restrictions.enabled = true and its rules differ from the remote's",
          },
          {
            operationId: "v1-update-ssl-enforcement-config",
            kind: "required",
            context: "the config file declares db.ssl_enforcement and it differs from the remote's",
          },
          {
            operationId: "v1-update-auth-service-config",
            kind: "required",
            context:
              "the config file's auth settings, a referenced email template file, or a resolved auth secret differ from the remote's",
          },
          {
            operationId: "v1-update-storage-config",
            kind: "required",
            context: "the config file's storage settings differ from the remote's",
          },
          {
            operationId: "v1-enable-database-webhook",
            kind: "required",
            context: "the config file sets experimental.webhooks.enabled = true",
          },
        ],
      },
      withContext(
        branchTarget,
        "the target is a branch (a UUID --remote, or the probe returned 404) and supabase/.temp/linked-project.json names a different project",
      ),
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...configPushDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
