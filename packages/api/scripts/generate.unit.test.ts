import * as Arr from "effect/Array";
import * as JsonSchema from "effect/JsonSchema";
import * as Codegen from "effect/Codegen";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import { describe, expect, test } from "vitest";

import type { OpenApiDocument, OpenApiOperation } from "./generate.ts";
import {
  expandSchemaShorthands,
  extractOperations,
  normalizeNullableJsonSchema,
  normalizeQueryParameterSchema,
  openStringEnums,
  operationMethodName,
  operationVersionFromPath,
  renderContracts,
  renderEffectClient,
  sanitizeOpenApiSchema,
} from "./generate.ts";

function jsonResponseOperation(
  operationId: string,
  pathParamName: string,
  responseSchema: Record<string, unknown>,
): OpenApiOperation {
  return {
    operationId,
    parameters: [{ name: pathParamName, in: "path", required: true, schema: { type: "string" } }],
    responses: {
      "200": {
        content: {
          "application/json": {
            schema: responseSchema,
          },
        },
      },
    },
  };
}

function twoVersionFixture(): OpenApiDocument {
  return {
    openapi: "3.0.0",
    info: { title: "Test API", version: "1.0.0" },
    paths: {
      "/v1/organizations/{slug}/members": {
        get: jsonResponseOperation("v1-list-organization-members", "slug", {
          type: "array",
          items: { type: "object", properties: {}, required: [] },
        }),
      },
      "/v1/projects/{ref}": {
        get: jsonResponseOperation("v1-get-a-project", "ref", {
          type: "object",
          properties: {},
          required: [],
        }),
      },
      "/v2/organizations/{slug}/members": {
        get: jsonResponseOperation("v2-list-organization-members", "slug", {
          type: "array",
          items: { type: "object", properties: {}, required: [] },
        }),
      },
      "/v2/projects/{ref}/config": {
        get: jsonResponseOperation("v2-get-a-project-config", "ref", {
          type: "object",
          properties: {},
          required: [],
        }),
      },
    },
  };
}

function renderOpenApiSchema(schema: Parameters<typeof JsonSchema.fromSchemaOpenApi3_0>[0]) {
  const normalized = normalizeNullableJsonSchema(
    JsonSchema.fromSchemaOpenApi3_0(sanitizeOpenApiSchema(schema)).schema,
  );
  const importedSchemas = SchemaRepresentation.fromJsonSchemaMultiDocument({
    dialect: "draft-2020-12",
    definitions: {},
    schemas: [normalized],
  });
  const { representations, references } = SchemaRepresentation.toRepresentations(
    Arr.map(importedSchemas, (schema) => schema.ast),
  );
  const module = new Codegen.Module();
  module.addSchemas({ Root: representations[0] }, { references });
  const runtime = module
    .finalize()
    .declarations[0]!.fragments.find((fragment) => fragment.startsWith("export const "))!;
  return runtime.replace(/^export const \w+ = /u, "");
}

describe("generate", () => {
  test("preserves nullable formatted strings in generated schemas", () => {
    expect(renderOpenApiSchema({ type: "string", format: "email", nullable: true })).toBe(
      'Schema.Union([Schema.String.annotate({ "format": "email" }), Schema.Null])',
    );
    expect(renderOpenApiSchema({ type: "string", format: "date-time", nullable: true })).toBe(
      'Schema.Union([Schema.String.annotate({ "format": "date-time" }), Schema.Null])',
    );
  });

  test("drops the spec's Z-only pattern from date-time strings (#6115)", () => {
    expect(
      renderOpenApiSchema({
        type: "string",
        format: "date-time",
        pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$",
        nullable: true,
      }),
    ).toBe('Schema.Union([Schema.String.annotate({ "format": "date-time" }), Schema.Null])');
  });

  test("drops even an offset-tolerant date-time pattern (#6115)", () => {
    // The spec's most permissive variant still rejects offset-less values and
    // the lowercase `t`/`z` RFC 3339 §5.6 allows, so no date-time pattern survives.
    const offsetTolerant =
      "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$";
    expect(
      renderOpenApiSchema({ type: "string", format: "date-time", pattern: offsetTolerant }),
    ).not.toContain("isPattern");
  });

  test("removes tautological propertyNames schemas without dropping a property named propertyNames", () => {
    expect(
      sanitizeOpenApiSchema({
        type: "object",
        propertyNames: { type: "string" },
        properties: {
          propertyNames: { type: "string" },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        propertyNames: { type: "string" },
      },
    });
  });

  test("rewrites const to a one-value enum without touching a property named const", () => {
    expect(
      sanitizeOpenApiSchema({
        type: "object",
        properties: { const: { type: "string", const: "fixed" } },
      }),
    ).toEqual({
      type: "object",
      properties: { const: { type: "string", enum: ["fixed"] } },
    });
  });

  test("reduces binary strings to their format, keeping nullability, without touching a property named contentEncoding", () => {
    expect(
      renderOpenApiSchema({
        type: "object",
        additionalProperties: false,
        properties: {
          eszip: { type: "string", format: "binary", contentEncoding: "binary" },
          described: { type: "string", format: "binary", description: "Raw ESZIP", nullable: true },
          contentEncoding: { type: "string", contentMediaType: "text/plain" },
        },
      }),
    ).toBe(
      'Schema.Struct({ "eszip": Schema.optionalKey(Schema.String.annotate({ "format": "binary" })), "described": Schema.optionalKey(Schema.Union([Schema.String.annotate({ "format": "binary" }), Schema.Null])), "contentEncoding": Schema.optionalKey(Schema.String) })',
    );
  });

  test("widens multi-value string enums and keeps single-value discriminators closed", () => {
    expect(
      openStringEnums({
        type: "object",
        properties: {
          status: { type: "string", enum: ["A", "B"] },
          kind: { type: "string", enum: ["only"] },
          level: { type: "integer", enum: [1, 2] },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        status: {
          anyOf: [
            { type: "string", enum: ["A", "B"] },
            { type: "string", format: "x-open-string" },
          ],
        },
        kind: { type: "string", enum: ["only"] },
        level: { type: "integer", enum: [1, 2] },
      },
    });
  });

  describe("open response enums", () => {
    const statusEnum = { type: "string", enum: ["A", "B"] };

    function enumFixture(options: { readonly sharedComponent: boolean }): OpenApiDocument {
      const responseSchema = {
        type: "object",
        properties: {
          status: statusEnum,
          shared: { $ref: "#/components/schemas/Shared" },
        },
        required: ["status", "shared"],
      };
      return {
        openapi: "3.0.0",
        info: { title: "Test API", version: "1.0.0" },
        components: {
          schemas: {
            Shared: {
              type: "object",
              properties: { mode: statusEnum },
              required: ["mode"],
            },
          },
        },
        paths: {
          "/v1/things": {
            get: jsonResponseOperation("v1-get-thing", "id", responseSchema),
            post: {
              operationId: "v1-create-thing",
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        status: statusEnum,
                        ...(options.sharedComponent
                          ? { shared: { $ref: "#/components/schemas/Shared" } }
                          : {}),
                      },
                      required: ["status"],
                    },
                  },
                },
              },
              responses: { "201": { description: "created" } },
            },
          },
        },
      } as unknown as OpenApiDocument;
    }

    test("responses accept unknown enum values while requests stay closed", () => {
      const document = enumFixture({ sharedComponent: false });
      const source = renderContracts(document, extractOperations(document));

      expect(source).toContain(
        "export const OpenString = Schema.declare((value: unknown): value is string & {} =>",
      );
      const outputs = source.slice(source.indexOf("V1GetThingOutput"));
      expect(outputs).toContain('Schema.Union([Schema.Literals(["A", "B"]), OpenString])');
      expect(source).toContain('"mode": Schema.Union([Schema.Literals(["A", "B"]), OpenString])');
      const inputs = source.slice(
        source.indexOf("V1CreateThingInput"),
        source.indexOf("V1GetThingInput"),
      );
      expect(inputs).toContain('Schema.Literals(["A", "B"])');
      expect(inputs).not.toContain("OpenString");
    });

    test("fails when an enum-bearing component is reachable from both a request and a response", () => {
      const document = enumFixture({ sharedComponent: true });

      expect(() => renderContracts(document, extractOperations(document))).toThrow(
        'Schema "Shared" has string enums and is reachable from both request and response schemas',
      );
    });
  });

  test("preserves null in nullable anyOf JSON values without an explicit type", () => {
    expect(
      renderOpenApiSchema({
        anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
        nullable: true,
      }),
    ).toBe("Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null])");
  });

  test("preserves null in nullable oneOf unions without an explicit type", () => {
    expect(
      renderOpenApiSchema({
        oneOf: [{ type: "string" }, { type: "number" }],
        nullable: true,
      }),
    ).toBe('Schema.Union([Schema.String, Schema.Finite, Schema.Null], { mode: "oneOf" })');
  });

  test("accepts booleans for string-encoded boolean query parameters", () => {
    expect(
      normalizeQueryParameterSchema(
        {
          name: "verify_jwt",
          in: "query",
          schema: { type: "string", example: true },
        },
        { type: "string" },
      ),
    ).toEqual({ anyOf: [{ type: "string" }, { type: "boolean" }] });

    expect(
      normalizeQueryParameterSchema(
        {
          name: "reveal",
          in: "query",
          description: "Boolean string, true or false",
          schema: { type: "string", example: "true" },
        },
        { type: "string" },
      ),
    ).toEqual({ anyOf: [{ type: "string" }, { type: "boolean" }] });

    expect(
      normalizeQueryParameterSchema(
        {
          name: "remove_addon",
          in: "query",
          description: "If true, also removes the custom domain add-on.",
          schema: { type: "string" },
        },
        { type: "string" },
      ),
    ).toEqual({ anyOf: [{ type: "string" }, { type: "boolean" }] });

    expect(
      normalizeQueryParameterSchema(
        {
          name: "slug",
          in: "query",
          schema: { type: "string", example: "hello-world" },
        },
        { type: "string" },
      ),
    ).toEqual({ type: "string" });
  });

  test("preserves arbitrary JSON in SSO attribute mapping defaults", () => {
    expect(
      renderOpenApiSchema({
        type: "object",
        properties: {
          default: {
            anyOf: [
              { type: "object", properties: {} },
              { type: "number" },
              { type: "string" },
              { type: "boolean" },
            ],
          },
        },
      }),
    ).toContain('"default": Schema.optionalKey(Schema.Json');
  });

  test("extractOperations derives version from the path and methodName from the operationId", () => {
    const operations = extractOperations(twoVersionFixture());

    expect(operations.map((operation) => operation.operationId)).toEqual([
      "v1-get-a-project",
      "v1-list-organization-members",
      "v2-get-a-project-config",
      "v2-list-organization-members",
    ]);
    expect(
      operations.map((operation) => ({
        version: operation.version,
        methodName: operation.methodName,
      })),
    ).toEqual([
      { version: "v1", methodName: "getAProject" },
      { version: "v1", methodName: "listOrganizationMembers" },
      { version: "v2", methodName: "getAProjectConfig" },
      { version: "v2", methodName: "listOrganizationMembers" },
    ]);

    const membersOperations = operations.filter(
      (operation) => operation.methodName === "listOrganizationMembers",
    );
    expect(membersOperations).toHaveLength(2);
    expect(membersOperations.map((operation) => operation.version)).toEqual(["v1", "v2"]);
  });

  test("operationMethodName strips a real v1 version prefix and passes unprefixed names through unchanged", () => {
    expect(operationMethodName("v1GetABranchConfig")).toBe("getABranchConfig");
    expect(operationMethodName("v1ListAllProjects")).toBe("listAllProjects");
    expect(operationMethodName("healthCheck")).toBe("healthCheck");
  });

  test("operationVersionFromPath reads the version segment from a versioned path", () => {
    expect(operationVersionFromPath("/v2/projects/{ref}/config")).toBe("v2");
  });

  test("operationVersionFromPath throws for a path with no version prefix", () => {
    expect(() => operationVersionFromPath("/health")).toThrow(
      "Expected a version-prefixed path, got /health",
    );
  });

  test("extractOperations throws when a path's version disagrees with the operationId's version prefix", () => {
    const document = {
      openapi: "3.0.0",
      paths: {
        "/v2/x": { get: jsonResponseOperation("v1-x", "x", { type: "object" }) },
      },
    };

    expect(() => extractOperations(document)).toThrow(
      'Operation "v1-x" at path "/v2/x" has operationId version "v1" that disagrees with the path-derived version "v2"',
    );
  });

  test("extractOperations throws when two operationIds camelize to the same (version, methodName) pair", () => {
    const document = {
      openapi: "3.0.0",
      paths: {
        "/v2/a": { get: jsonResponseOperation("v2-get-config", "x", { type: "object" }) },
        "/v2/b": { get: jsonResponseOperation("v2-get--config", "x", { type: "object" }) },
      },
    };

    expect(() => extractOperations(document)).toThrow(
      'Duplicate namespace method "v2.getConfig": "v2-get--config" (GET /v2/b) collides with "v2-get-config" (GET /v2/a)',
    );
  });

  test("renderEffectClient emits both version namespaces with the shared method name", () => {
    const document = twoVersionFixture();
    const operations = extractOperations(document);
    const source = renderEffectClient(operations);

    expect(source).toContain("  v1: {");
    expect(source).toContain("  v2: {");

    const v1Block = source.slice(source.indexOf("  v1: {"), source.indexOf("  v2: {"));
    const v2Block = source.slice(source.indexOf("  v2: {"));
    expect(v1Block).toContain("listOrganizationMembers: (");
    expect(v2Block).toContain("listOrganizationMembers: (");

    expect(v2Block).toContain('"v2ListOrganizationMembers"');
  });

  test("renderContracts includes both versioned operation names and the raw kebab operationIds", () => {
    const document = twoVersionFixture();
    const operations = extractOperations(document);
    const source = renderContracts(document, operations);

    expect(source).toContain('"v1ListOrganizationMembers": {');
    expect(source).toContain('"v2ListOrganizationMembers": {');
    expect(source).toContain('  "v1-list-organization-members": "v1ListOrganizationMembers",');
    expect(source).toContain('  "v2-list-organization-members": "v2ListOrganizationMembers",');
  });
});

describe("expandSchemaShorthands", () => {
  test("expands shorthands in code but leaves string literals and comments intact", () => {
    const code = [
      "const a = Schema.Int;",
      "const b = Schema.Literal(\"Schema.Int\", 'Schema.Finite', `Schema.Int`);",
      "// Schema.Finite stays",
      "const c = Schema.Finite;",
    ].join("\n");

    const out = expandSchemaShorthands(code);

    expect(out).toContain("Schema.Literal(\"Schema.Int\", 'Schema.Finite', `Schema.Int`)");
    expect(out).toContain("// Schema.Finite stays");
    expect(out).toContain("const a = Schema.Number.check(Schema.isInt()");
    expect(out).toContain("const c = Schema.Number.check(Schema.isFinite()");
  });
});
