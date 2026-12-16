import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { projectsDelete } from "./delete.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../command-search/surface/search-hints.ts";

const config = {
  ref: Argument.String("ref").pipe(
    Argument.withDescription("Project ref to delete."),
    Argument.optional,
  ),
};
export type ProjectsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

export const projectsDeleteCommand = Command.make("delete", config).pipe(
  withSearchHints({
    intents: ["permanently remove a hosted project", "tear down a project I no longer need"],
    keywords: ["destroy", "remove project"],
  }),
  Command.withDescription("Delete a Supabase project."),
  Command.withShortDescription("Delete a project"),
  Command.withExamples([
    {
      command: "supabase projects delete abcdefghijklmnopqrst",
      description: "Delete a project by ref",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-list-all-projects",
            kind: "required",
            context:
              "no ref argument (or an empty one) and an interactive terminal (stdin TTY and text output); SUPABASE_PROJECT_ID and supabase/.temp/project-ref are ignored",
          },
          { operationId: "v1-delete-a-project", kind: "required" },
        ],
      },
      linkedProjectCache,
    ),
  ),
  Command.withHandler((flags) =>
    projectsDelete(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(managementApiRuntimeLayer(["projects", "delete"])),
  withTargetPolicy({ group: "account", consent: "no" }),
);
