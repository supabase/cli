import { Effect, Option, Predicate, Schema } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../../command-internal/command-permissions/model.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
} from "../../../command-internal/struct-output.encoders.ts";
import { renderProjectsListTable, type LinkedProject } from "../projects.format.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { projectsList } from "./list.handler.ts";
import { PROJECTS_LIST_SHAPE, PROJECTS_TOML_WRAPPER_SHAPE } from "./list.format.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {};
export type ProjectsListFlags = CliCommand.Command.Config.Infer<typeof config>;

const resolveProjectsListProject = Effect.fn("projects.list.resolveProject")(function* (
  _flags: ProjectsListFlags,
) {
  const resolver = yield* ProjectRefResolver;
  return yield* resolver.resolveOptional(Option.none());
});

// The API projection preserves unknown fields and field order on the wire.
const linkedProject = Schema.declare(
  (value): value is LinkedProject =>
    Predicate.isObject(value) && typeof Reflect.get(value, "linked") === "boolean",
);

export const projectsListDelivery = {
  config,
  handler: projectsList,
  resolveProject: resolveProjectsListProject,
  output: Schema.Struct({ projects: Schema.Array(linkedProject), message: Schema.Literal("") }),
  hooks: {
    onV3ResultEncode: (
      { output: { projects } }: Effect.Success<ReturnType<typeof projectsList>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeSortedJson(projects);
      if (outputFlag === "yaml") return encodeStructYaml(projects, PROJECTS_LIST_SHAPE);
      if (outputFlag === "toml")
        return encodeStructToml(
          { projects: projects.length ? projects : undefined },
          PROJECTS_TOML_WRAPPER_SHAPE,
        );
      return format === "text" ? renderProjectsListTable(projects) : undefined;
    },
  },
};

export const projectsListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see all my projects and their refs",
      "find a project reference id",
      "which projects do I have access to",
    ],
    keywords: ["project ref", "ref id"],
  }),
  Command.withDescription("List all Supabase projects the logged-in user can access."),
  Command.withShortDescription("List all projects"),
  Command.withExamples([
    {
      command: "supabase projects list",
      description: "List all projects",
    },
    {
      command: "supabase projects list --output-format json",
      description: "Machine-readable JSON output",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-projects", kind: "required" }] },
      withContext(
        linkedProjectCache,
        "a linked ref from SUPABASE_PROJECT_ID or supabase/.temp/project-ref",
      ),
    ),
  ),
  withManagedHandler({
    ...projectsListDelivery,
    runtime: managementApiRuntime(["projects", "list"]),
  }),
  withTargetPolicy({ group: "account", consent: "none" }),
  withImpact("read"),
);
