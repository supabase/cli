import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { notebookCreate, notebookRead, notebooksList } from "../notebooks.shared.ts";
import { notebooksPull } from "./pull.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  notebookId: Argument.String("Notebook id").pipe(
    Argument.withDescription(
      "UUID of the notebook to replace locally. Pulls only locally missing notebooks if omitted.",
    ),
    Argument.optional,
  ),
  ...projectTargetFlags(),
} as const;

export type NotebooksPullFlags = CliCommand.Command.Config.Infer<typeof config>;

// Exported so integration tests can drive the exact wiring `Command.withHandler`
// uses below, instead of re-asserting the generic instrumentation mechanism.
export const notebooksPullHandler = (flags: NotebooksPullFlags) =>
  notebooksPull(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling);

export const notebooksPullCommand = Command.make("pull", config).pipe(
  withSearchHints({
    intents: [
      "download notebooks from the project to local files",
      "fetch dashboard notebooks into my repo",
      "save a hosted notebook to disk",
    ],
    keywords: ["download notebook"],
  }),
  Command.withDescription(
    "Write the linked Supabase project's notebooks into supabase/notebooks. Without a notebook id, existing local files are preserved and only missing notebooks are written.",
  ),
  Command.withShortDescription("Pull notebooks from Supabase"),
  Command.withExamples([
    {
      command: "supabase notebooks pull",
      description: "Pull every notebook from the linked project",
    },
    {
      command: "supabase notebooks pull 44444444-4444-4444-8444-444444444444",
      description: "Replace the local copy of one notebook by id",
    },
  ]),
  withPermissions(
    compose(
      { operations: [] },
      projectRefPicker,
      withContext(notebooksList, "no notebook id argument"),
      withContext(
        notebookRead,
        "a notebook id argument, or no id argument and a project notebook with no file in supabase/notebooks",
      ),
      withContext(
        notebookCreate,
        "no notebook id argument, local notebooks the project lacks, stdout a TTY with text output, and the create answer",
      ),
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler(notebooksPullHandler),
  Command.provide(managementApiRuntimeLayer(["notebooks", "pull"])),
  withTargetPolicy({
    group: "hosted",
    consent: "none",
    consentExemptReason: "creates project notebooks only after an interactive reconcile choice",
  }),
  withImpact("destructive"),
);
