import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { notebooksPushOutput, notebooksRuntime } from "../notebooks.output.ts";
import { notebookCreate, notebookRead, notebooksList } from "../notebooks.shared.ts";
import { notebooksPush } from "./push.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  notebookName: Argument.String("Notebook name").pipe(
    Argument.withDescription("Name of the notebook to push. Pushes all if omitted."),
    Argument.optional,
  ),
  ...projectTargetFlags(),
} as const;

export type NotebooksPushFlags = CliCommand.Command.Config.Infer<typeof config>;

export const notebooksPushDelivery = { config, handler: notebooksPush, ...notebooksPushOutput };

export const notebooksPushCommand = Command.make("push", config).pipe(
  withSearchHints({
    intents: [
      "upload local notebooks to the project",
      "publish my edited notebook files to the dashboard",
      "sync notebooks from disk to hosted project",
    ],
    keywords: ["upload notebook"],
  }),
  Command.withDescription(
    "Write supabase/notebooks into the linked Supabase project. If no notebook name is provided, pushes all of them and asks what to do about project notebooks the directory does not have.",
  ),
  Command.withShortDescription("Push notebooks to Supabase"),
  Command.withExamples([
    {
      command: "supabase notebooks push",
      description: "Push every notebook in supabase/notebooks to the linked project",
    },
    {
      command: "supabase notebooks push sales-dashboard",
      description: "Push a single notebook by name",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v2-update-notebook",
            kind: "required",
            context: "a notebook file whose name a project notebook carries",
          },
          {
            operationId: "v2-delete-notebook",
            kind: "required",
            context:
              "no notebook name argument, project notebooks with no local file, stdout a TTY with text output, and the delete answer",
          },
        ],
      },
      projectRefPicker,
      notebooksList,
      withContext(notebookCreate, "a notebook file whose name no project notebook carries"),
      withContext(
        notebookRead,
        "no notebook name argument, project notebooks with no local file, stdout a TTY with text output, and the write-locally answer",
      ),
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...notebooksPushDelivery, runtime: notebooksRuntime("push") }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
