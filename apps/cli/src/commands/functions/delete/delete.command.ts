import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { Schema } from "effect";
import { aqua } from "../../../command-internal/colors.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { functionsDelete, resolveFunctionsDeleteProject } from "./delete.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  functionName: Argument.String("Function name").pipe(
    Argument.withDescription("Name of the Function to delete."),
  ),
  ...projectTargetFlags(),
} as const;

export type FunctionsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

const resultSchema = Schema.Struct({
  function_slug: Schema.String,
  project_ref: Schema.String,
  message: Schema.Literal("Deleted Edge Function."),
});
export const deleteExecution = {
  config,
  output: resultSchema,
  handler: functionsDelete,
  resolveProject: resolveFunctionsDeleteProject,
  hooks: {
    onResultReady: ({ output }: { output: typeof resultSchema.Type }, { ux }: ResultReadyContext) =>
      ux.writeStdoutLine(
        () =>
          `Deleted Function ${aqua(output.function_slug, process.stdout)} from project ${aqua(output.project_ref, process.stdout)}.`,
      ),
  },
};

export const functionsDeleteCommand = Command.make("delete", config).pipe(
  withSearchHints({
    intents: [
      "remove an edge function from the hosted project",
      "undeploy a function",
      "take a function offline",
    ],
    keywords: ["undeploy", "remove"],
  }),
  withSidebar({ title: "Delete a function" }),
  Command.withDescription(
    "Delete a Function from the linked Supabase project. This does NOT remove the Function locally.",
  ),
  Command.withShortDescription("Delete a Function from Supabase"),
  Command.withExamples([
    {
      command: "supabase functions delete hello-world",
      description: "Delete a deployed function from the linked project",
    },
    {
      command: "supabase functions delete hello-world --remote=abcdefghijklmnopqrst",
      description: "Delete a deployed function from a specific project",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-delete-a-function", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...deleteExecution,
    runtime: managementApiRuntime(["functions", "delete"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
