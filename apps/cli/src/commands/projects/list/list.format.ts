import {
  type OutputShape,
  shapeBool,
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTomlListWrapper,
} from "../../../command-internal/struct-output.encoders.ts";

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
