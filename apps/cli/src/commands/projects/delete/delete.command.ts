import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { projectsDelete } from "./delete.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ref: Argument.String("ref").pipe(
    Argument.withDescription("Project ref to delete."),
    Argument.optional,
  ),
};
export type ProjectsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["projects", "delete"]);
export const projectsDeleteDelivery = {
  config,
  output: Schema.Struct({ name: Schema.String, message: Schema.Literal("Deleted project") }),
  handler: projectsDelete,
  hooks: {
    onV3ResultEncode: (
      { output }: Effect.Success<ReturnType<typeof projectsDelete>>,
      { format }: V3ResultEncodeContext,
    ) => (format === "text" ? `Deleted project: ${output.name}\n` : undefined),
  },
};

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
  withManagedHandler({
    ...projectsDeleteDelivery,
    runtime: {
      ...runtime,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "account", consent: "no" }),
  withImpact("destructive"),
);
