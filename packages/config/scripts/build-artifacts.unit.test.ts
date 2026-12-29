import { describe, expect, test } from "vitest";
import { toCliConfigJsonSchema } from "../src/core/lib/cli-config/base.ts";
import { toProjectConfigJsonSchema } from "../src/core/lib/project-config/project-schema.ts";
import { CLI_CONFIG_SCHEMA_URL, PROJECT_CONFIG_SCHEMA_URL } from "../src/shared/schema-metadata.ts";
import { withSchemaMetadata } from "./json-schema-postprocess.ts";

// Regression coverage for `dist/schema.json` and `dist/project-schema.json`, built in
// memory via the same pure functions `scripts/build.ts` calls: every number schema is
// finite, so no non-finite `anyOf` split reaches them.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function findAnyOfWithNonFiniteEnum(node: unknown, into: Array<unknown>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      findAnyOfWithNonFiniteEnum(item, into);
    }
    return;
  }
  if (!isRecord(node)) {
    return;
  }
  const anyOf = node["anyOf"];
  if (Array.isArray(anyOf) && anyOf.length === 2) {
    const hasNumber = anyOf.some((branch) => isRecord(branch) && branch["type"] === "number");
    const hasNonFiniteEnum = anyOf.some(
      (branch) =>
        isRecord(branch) &&
        branch["type"] === "string" &&
        Array.isArray(branch["enum"]) &&
        branch["enum"].every(
          (value) => typeof value === "string" && ["Infinity", "-Infinity", "NaN"].includes(value),
        ),
    );
    if (hasNumber && hasNonFiniteEnum) {
      into.push(node);
    }
  }
  for (const value of Object.values(node)) {
    findAnyOfWithNonFiniteEnum(value, into);
  }
}

const cliDocument = withSchemaMetadata(toCliConfigJsonSchema(), {
  id: CLI_CONFIG_SCHEMA_URL,
  title: "Supabase CLI config (CliConfig)",
  description: "test",
});

const projectDocument = withSchemaMetadata(toProjectConfigJsonSchema(), {
  id: PROJECT_CONFIG_SCHEMA_URL,
  title: "Supabase hosted project config (ProjectConfig)",
  description: "test",
});

describe("published JSON Schema artifacts", () => {
  test.each([
    ["schema.json", cliDocument],
    ["project-schema.json", projectDocument],
  ])("%s carries no anyOf-with-non-finite-enum pattern anywhere", (_name, document) => {
    const matches: Array<unknown> = [];
    findAnyOfWithNonFiniteEnum(document, matches);
    expect(matches).toEqual([]);
  });

  test("schema.json's api.max_rows carries both description and default", () => {
    const properties = cliDocument["properties"];
    if (!isRecord(properties) || !isRecord(properties["api"])) {
      throw new Error("expected properties.api to be an object");
    }
    const apiProperties = properties["api"]["properties"];
    if (!isRecord(apiProperties) || !isRecord(apiProperties["max_rows"])) {
      throw new Error("expected properties.api.properties.max_rows to be an object");
    }
    const maxRows = apiProperties["max_rows"];
    const anyOf = maxRows["anyOf"];
    if (!Array.isArray(anyOf) || !isRecord(anyOf[0])) {
      throw new Error("expected max_rows to be an anyOf of the number and an env() string");
    }
    expect(anyOf[0]["type"]).toBe("number");
    expect(typeof maxRows["description"]).toBe("string");
    expect(maxRows["default"]).toBe(1000);
  });

  test.each([
    ["schema.json", cliDocument, CLI_CONFIG_SCHEMA_URL, "Supabase CLI config (CliConfig)"],
    [
      "project-schema.json",
      projectDocument,
      PROJECT_CONFIG_SCHEMA_URL,
      "Supabase hosted project config (ProjectConfig)",
    ],
  ])("%s carries $schema, $id, and title", (_name, document, id, title) => {
    expect(document["$schema"]).toBe("http://json-schema.org/draft-07/schema#");
    expect(document["$id"]).toBe(id);
    expect(document["title"]).toBe(title);
  });
});
