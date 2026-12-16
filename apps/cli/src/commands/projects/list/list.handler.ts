import { operationDefinitions } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { resolveLinkedParentRef } from "../../../command-internal/parent-project-ref.ts";
import {
  type OutputShape,
  shapeBool,
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTomlListWrapper,
} from "../../../command-internal/struct-output.encoders.ts";
import { sanitizeErrorBody } from "../../../command-internal/http-errors.ts";
import {
  ProjectsEnvNotSupportedError,
  ProjectsListNetworkError,
  ProjectsListUnexpectedStatusError,
} from "../projects.errors.ts";
import { type LinkedProject, readProjectField } from "../projects.format.ts";
import type { ProjectsListFlags } from "./list.command.ts";

/**
 * Struct spec for the linked-project projection: an embedded project
 * response (fields inlined first, in declaration order) plus the
 * CLI-added `Linked bool`.
 */
const LINKED_PROJECT_SHAPE: OutputShape = shapeStruct([
  ["created_at", shapeString],
  [
    "database",
    shapeStruct([
      ["host", shapeString],
      ["postgres_engine", shapeString],
      ["release_channel", shapeString],
      ["version", shapeString],
    ]),
  ],
  ["id", shapeString],
  ["name", shapeString],
  ["organization_id", shapeString],
  ["organization_slug", shapeString],
  ["ref", shapeString],
  ["region", shapeString],
  ["status", shapeString],
  ["linked", shapeBool],
]);

export const PROJECTS_LIST_SHAPE = shapeSlice(LINKED_PROJECT_SHAPE);

export const PROJECTS_TOML_WRAPPER_SHAPE = shapeTomlListWrapper("projects", LINKED_PROJECT_SHAPE);

export const projectsList = Effect.fn("projects.list")(function* (
  _flags: ProjectsListFlags,
  linkedRef: Option.Option<string>,
) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;

  const fetching =
    output.format === "text" ? yield* output.task("Fetching projects...") : undefined;

  // `executeRaw` skips response decoding so projects are emitted as the API returned them,
  // including fields the generated schema does not declare.
  const response = yield* api.executeRaw(operationDefinitions.v1ListAllProjects, {}).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.mapError(
      (cause) => new ProjectsListNetworkError({ message: `failed to list projects: ${cause}` }),
    ),
  );

  if (response.status !== 200) {
    const body = sanitizeErrorBody(yield* response.text.pipe(Effect.orElseSucceed(() => "")));
    yield* fetching?.fail() ?? Effect.void;
    return yield* new ProjectsListUnexpectedStatusError({
      status: response.status,
      body,
      message: `Unexpected error retrieving projects: ${body}`,
    });
  }

  const parsed = yield* response.json.pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.mapError(
      (cause) =>
        new ProjectsListUnexpectedStatusError({
          status: response.status,
          body: "",
          message: `Unexpected error retrieving projects: ${cause}`,
          decode: true,
        }),
    ),
  );
  if (!Array.isArray(parsed)) {
    yield* fetching?.fail() ?? Effect.void;
    return yield* new ProjectsListUnexpectedStatusError({
      status: response.status,
      body: "",
      message: "Unexpected error retrieving projects: response was not an array",
      decode: true,
    });
  }
  yield* fetching?.clear ?? Effect.void;

  // Prints the not-linked message to stderr but still renders the table below.
  if (Option.isNone(linkedRef)) {
    yield* output.raw("Cannot find project ref. Have you run supabase link?\n", "stderr");
  }

  // `markerRef` decides which row shows as linked, since a linked branch's own ref never
  // matches a project row here. An exact match on `linkedRef` wins outright; only when it
  // misses do we fall back to the parent chain (env → linked-project.json → project-ref file).
  let markerRef = linkedRef;
  if (Option.isSome(linkedRef)) {
    const hasExactMatch = parsed.some(
      (project) => readProjectField(project, "id") === linkedRef.value,
    );
    if (!hasExactMatch) {
      const parent = yield* resolveLinkedParentRef();
      markerRef = parent.kind === "resolved" ? Option.some(parent.ref) : Option.none();
    }
  }

  const projects: ReadonlyArray<LinkedProject> = parsed.map((project) => ({
    ...(typeof project === "object" && project !== null ? project : {}),
    linked: Option.isSome(markerRef) && readProjectField(project, "id") === markerRef.value,
  }));

  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new ProjectsEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  return { output: { projects, message: "" as const } };
});
