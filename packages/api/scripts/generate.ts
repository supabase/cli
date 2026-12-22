#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import * as JsonSchema from "effect/JsonSchema";
import * as Codegen from "effect/Codegen";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

import { buildOpenApiSpec } from "./openapi-spec.ts";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
type OpenApiHttpMethod = Lowercase<HttpMethod>;

export type OpenApiDocument = {
  readonly openapi: string;
  readonly info?: {
    readonly title?: string;
    readonly version?: string;
  };
  readonly paths: Record<string, Partial<Record<OpenApiHttpMethod, OpenApiOperation>>>;
  readonly components?: {
    readonly schemas?: Record<string, OpenApiSchema>;
  };
};

export type OpenApiOperation = {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly parameters?: ReadonlyArray<OpenApiParameter>;
  readonly requestBody?: OpenApiRequestBody;
  readonly responses?: Record<string, OpenApiResponse>;
  readonly "x-fga-permissions"?: ReadonlyArray<ReadonlyArray<string>>;
  readonly "x-oauth-scope"?: string;
};

type OpenApiRequestBody = {
  readonly required?: boolean;
  readonly content?: Record<string, OpenApiMediaType>;
};

type OpenApiResponse = {
  readonly content?: Record<string, OpenApiMediaType>;
};

type OpenApiMediaType = {
  readonly schema?: OpenApiSchema;
};

type OpenApiParameter = {
  readonly name: string;
  readonly in: "path" | "query" | "header" | "cookie";
  readonly required?: boolean;
  readonly description?: string;
  readonly schema?: OpenApiSchema;
};

type OpenApiSchema = {
  [key: string]: unknown;
  readonly $ref?: string;
  readonly type?: string;
  readonly description?: string;
  readonly enum?: ReadonlyArray<unknown>;
  readonly nullable?: boolean;
  readonly deprecated?: boolean;
  readonly format?: string;
  readonly items?: OpenApiSchema;
  readonly properties?: Record<string, OpenApiSchema>;
  readonly required?: ReadonlyArray<string>;
  readonly oneOf?: ReadonlyArray<OpenApiSchema>;
  readonly anyOf?: ReadonlyArray<OpenApiSchema>;
  readonly allOf?: ReadonlyArray<OpenApiSchema>;
  readonly additionalProperties?: boolean | OpenApiSchema;
};

type ObjectShape = {
  readonly properties: Record<string, OpenApiSchema>;
  readonly required: ReadonlySet<string>;
};

type RequestBodyDefinition =
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "json";
      readonly contentType: "application/json";
      readonly fields: ReadonlyArray<string>;
    }
  | {
      readonly kind: "body";
      readonly contentType:
        | "application/json"
        | "application/x-www-form-urlencoded"
        | "multipart/form-data"
        | "application/vnd.denoland.eszip";
      readonly field: "body";
    };

type ResponseDefinition =
  | {
      readonly kind: "json";
    }
  | {
      readonly kind: "text";
    }
  | {
      readonly kind: "void";
    };

type OperationDefinition = {
  readonly operationId: string;
  readonly operationName: string;
  readonly schemaBase: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly version: string;
  readonly methodName: string;
  readonly description: string;
  readonly pathParams: ReadonlyArray<string>;
  readonly queryParams: ReadonlyArray<string>;
  readonly headerParams: ReadonlyArray<string>;
  readonly requestBody: RequestBodyDefinition;
  readonly response: ResponseDefinition;
  readonly inputSchemaName: string;
  readonly outputSchemaName: string;
  readonly inputSchema: OpenApiSchema;
  readonly outputSchema?: OpenApiSchema;
};

const httpMethodOrder = ["get", "post", "put", "patch", "delete", "head"] as const;
const httpMethods: Record<OpenApiHttpMethod, HttpMethod> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  head: "HEAD",
};

const sourceSpecPath = fileURLToPath(new URL("../src/generated/openapi.json", import.meta.url));
const generatedDir = fileURLToPath(new URL("../src/generated", import.meta.url));

class GenerateError extends Schema.TaggedError<GenerateError, { readonly brand: unique symbol }>()(
  "GenerateError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const generationStep = <A>(step: () => A) =>
  Effect.try({
    try: step,
    catch: (cause) =>
      new GenerateError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const loadSpec = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const source = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    yield* fs.readFile(sourceSpecPath),
  );
  return yield* generationStep(() => parseSpec(source));
});

function parseSpec(source: string): OpenApiDocument {
  const parsed = JSON.parse(source);
  if (!isRecord(parsed) || !isRecord(parsed.paths)) {
    throw new Error(`Invalid OpenAPI document at ${sourceSpecPath}`);
  }

  const paths: OpenApiDocument["paths"] = {};
  for (const [pathName, pathValue] of Object.entries(parsed.paths)) {
    if (isRecord(pathValue)) {
      paths[pathName] = pathValue;
    }
  }

  let components: OpenApiDocument["components"] | undefined;
  if (isRecord(parsed.components) && isRecord(parsed.components.schemas)) {
    const schemas: Record<string, OpenApiSchema> = {};
    for (const [name, schema] of Object.entries(parsed.components.schemas)) {
      if (isRecord(schema)) {
        schemas[name] = schema;
      }
    }
    components = { schemas };
  }

  return {
    openapi: typeof parsed.openapi === "string" ? parsed.openapi : "3.0.0",
    info: isRecord(parsed.info)
      ? {
          title: typeof parsed.info.title === "string" ? parsed.info.title : undefined,
          version: typeof parsed.info.version === "string" ? parsed.info.version : undefined,
        }
      : undefined,
    paths,
    components,
  };
}

function camelize(value: string): string {
  let out = "";
  let hadSymbol = false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      out += hadSymbol ? value[index]!.toUpperCase() : value[index]!;
      hadSymbol = false;
    } else if (code >= 48 && code <= 57) {
      if (out.length > 0) {
        out += value[index]!;
        hadSymbol = true;
      }
    } else if (out.length > 0) {
      hadSymbol = true;
    }
  }
  return out;
}

function identifier(value: string): string {
  const camel = camelize(value);
  return camel[0] ? camel[0].toUpperCase() + camel.slice(1) : camel;
}

// OpenAPI's `format: "uuid"` is a hint, not validation, so a project-ref string
// can match both branches of a `oneOf [project-ref, uuid]` union unless a
// concrete pattern is added; kept in sync with contracts.ts's inline uuid patch.
const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

// Keys stripped from a schema node because they describe documentation/example
// values, not the value's shape.
const SCHEMA_METADATA_KEYS = new Set(["default", "example", "examples"]);
const CONTENT_ANNOTATION_KEYS = new Set(["contentEncoding", "contentMediaType"]);

// `inPropertiesMap` tracks whether the current object is the value of a
// `properties: {...}` map; there, keys are user-defined property names (which may
// legitimately be `"default"`, `"example"`, etc.) and must not be stripped, or a
// schema like `{ properties: { default: {...} } }` loses that property entirely.
function isArbitraryJsonDefault(schema: OpenApiSchema): boolean {
  const members = schema.oneOf ?? schema.anyOf;
  if (members?.length !== 4) {
    return false;
  }
  const types = new Set(members.map((member) => member.type));
  return (
    types.size === 4 &&
    types.has("object") &&
    types.has("number") &&
    types.has("string") &&
    types.has("boolean")
  );
}

export function sanitizeOpenApiSchema(
  schema: OpenApiSchema,
  inPropertiesMap = false,
): OpenApiSchema {
  const sanitized: OpenApiSchema = {};

  for (const [key, rawValue] of Object.entries(schema)) {
    if (!inPropertiesMap && SCHEMA_METADATA_KEYS.has(key)) {
      continue;
    }

    // The OpenAPI 3.0 converter rejects `propertyNames`; key constraints are left to the server.
    if (!inPropertiesMap && key === "propertyNames" && isRecord(rawValue)) {
      continue;
    }

    // The OpenAPI 3.0 converter rejects the annotation-only content keywords; `format` still
    // carries the encoding.
    if (!inPropertiesMap && CONTENT_ANNOTATION_KEYS.has(key)) {
      continue;
    }

    // The OpenAPI 3.0 converter rejects `const`; a one-value `enum` is equivalent.
    if (!inPropertiesMap && key === "const") {
      Object.assign(sanitized, { enum: [rawValue] });
      continue;
    }

    if (Array.isArray(rawValue)) {
      sanitized[key] = rawValue.map((entry) =>
        isRecord(entry) ? sanitizeOpenApiSchema(entry) : entry,
      );
      continue;
    }

    if (isRecord(rawValue)) {
      if (inPropertiesMap && key === "default" && isArbitraryJsonDefault(rawValue)) {
        sanitized[key] = {};
        continue;
      }
      // The immediate children of `properties: {...}` are property-name keys
      // mapping to schemas; recurse with `inPropertiesMap=true` so the
      // metadata-stripping logic skips that level.
      const recurseInPropertiesMap = !inPropertiesMap && key === "properties";
      sanitized[key] = sanitizeOpenApiSchema(rawValue, recurseInPropertiesMap);
      continue;
    }

    sanitized[key] = rawValue;
  }

  // Binary bodies are rewritten to `BinaryInput` by matching the bare format annotation, so
  // extra annotations such as `description` would leave them typed as plain strings.
  if (sanitized.type === "string" && sanitized.format === "binary") {
    return {
      type: "string",
      format: "binary",
      ...(sanitized.nullable === true ? { nullable: true } : {}),
    };
  }

  if (
    sanitized.type === "string" &&
    sanitized.format === "uuid" &&
    sanitized.pattern === undefined
  ) {
    sanitized.pattern = UUID_PATTERN;
  }

  // The spec's `date-time` pattern rejects timestamps the Management API actually
  // emits (offset-less values, lowercase `t`/`z`); keep `format` but drop the
  // pattern rather than guessing every shape the API may serialize.
  if (sanitized.type === "string" && sanitized.format === "date-time") {
    delete sanitized.pattern;
  }

  if (sanitized.nullable === true && sanitized.type === undefined) {
    for (const keyword of ["anyOf", "oneOf"] as const) {
      const variants = sanitized[keyword];
      if (Array.isArray(variants)) {
        const normalized = { ...sanitized, [keyword]: [...variants, { type: "null" }] };
        delete normalized.nullable;
        return normalized;
      }
    }
  }

  return sanitized;
}

function convertSchemaToDraft2020(
  schema: OpenApiSchema,
  options?: { readonly openEnums: boolean },
) {
  const sanitized = sanitizeOpenApiSchema(schema);
  const prepared = options?.openEnums === true ? openStringEnums(sanitized) : sanitized;
  return (
    prepared.$schema === JsonSchema.META_SCHEMA_URI_DRAFT_2020_12
      ? JsonSchema.fromSchemaDraft2020_12(prepared)
      : JsonSchema.fromSchemaOpenApi3_0(prepared)
  ).schema;
}

const OPEN_STRING_FORMAT = "x-open-string";
const COMPONENT_REF_PREFIX = "#/components/schemas/";

function isOpenableStringEnum(schema: OpenApiSchema): boolean {
  if (!Array.isArray(schema.enum) || (schema.type !== undefined && schema.type !== "string")) {
    return false;
  }
  const values = schema.enum.filter((value) => value !== null);
  return values.length > 1 && values.every((value) => typeof value === "string");
}

/**
 * Widens every multi-value string enum to `enum | any string`. Single-value enums stay closed
 * because they tag union variants, and widening them would make variant matching ambiguous.
 */
export function openStringEnums(schema: OpenApiSchema): OpenApiSchema {
  const visitSchema = (value: OpenApiSchema): OpenApiSchema => {
    const visited: OpenApiSchema = {};
    for (const [key, entry] of Object.entries(value)) {
      visited[key] = visit(entry);
    }
    return isOpenableStringEnum(visited)
      ? { anyOf: [visited, { type: "string", format: OPEN_STRING_FORMAT }] }
      : visited;
  };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (!isRecord(value)) {
      return value;
    }
    return visitSchema(value);
  };
  return visitSchema(schema);
}

function collectComponentRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectComponentRefs(entry, into);
    }
  } else if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === "$ref" && typeof entry === "string" && entry.startsWith(COMPONENT_REF_PREFIX)) {
        into.add(entry.slice(COMPONENT_REF_PREFIX.length));
      } else {
        collectComponentRefs(entry, into);
      }
    }
  }
}

function componentRefClosure(
  components: Record<string, OpenApiSchema>,
  roots: ReadonlyArray<OpenApiSchema>,
): ReadonlySet<string> {
  const pending = new Set<string>();
  for (const root of roots) {
    collectComponentRefs(root, pending);
  }
  const reachable = new Set<string>();
  for (const name of pending) {
    if (reachable.has(name)) {
      continue;
    }
    reachable.add(name);
    const component = components[name];
    if (component !== undefined) {
      collectComponentRefs(component, pending);
    }
  }
  return reachable;
}

function containsOpenableStringEnum(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsOpenableStringEnum);
  }
  return (
    isRecord(value) &&
    (isOpenableStringEnum(value) || Object.values(value).some(containsOpenableStringEnum))
  );
}

/**
 * Components reachable from response schemas whose string enums are widened. A component that
 * both requests and responses reach would need two variants, which the generator does not model.
 */
function outputEnumComponents(
  components: Record<string, OpenApiSchema>,
  operations: ReadonlyArray<OperationDefinition>,
): ReadonlySet<string> {
  const outputRoots = operations.flatMap((operation) =>
    operation.response.kind !== "void" && operation.outputSchema ? [operation.outputSchema] : [],
  );
  const outputReachable = componentRefClosure(components, outputRoots);
  const inputReachable = componentRefClosure(
    components,
    operations.map((operation) => operation.inputSchema),
  );
  for (const name of outputReachable) {
    const component = components[name];
    if (
      inputReachable.has(name) &&
      component !== undefined &&
      containsOpenableStringEnum(sanitizeOpenApiSchema(component))
    ) {
      throw new Error(
        `Schema "${name}" has string enums and is reachable from both request and response schemas; response enums are widened, so it cannot be shared.`,
      );
    }
  }
  return outputReachable;
}

function containsBinarySchema(schema: OpenApiSchema): boolean {
  if (schema.$ref !== undefined) {
    return false;
  }
  if (schema.type === "string" && schema.format === "binary") {
    return true;
  }
  if (schema.items && containsBinarySchema(schema.items)) {
    return true;
  }
  if (schema.properties && Object.values(schema.properties).some(containsBinarySchema)) {
    return true;
  }
  if (schema.oneOf?.some(containsBinarySchema)) {
    return true;
  }
  if (schema.anyOf?.some(containsBinarySchema)) {
    return true;
  }
  if (schema.allOf?.some(containsBinarySchema)) {
    return true;
  }
  return (
    typeof schema.additionalProperties === "object" &&
    containsBinarySchema(schema.additionalProperties)
  );
}

function replaceBinarySchemaCode(code: string): string {
  return code.replace(/Schema\.String\.annotate\(\{\s*"format":\s*"binary"\s*\}\)/g, "BinaryInput");
}

// Renders the shorthands newer Effect codegen emits in their expanded form, so the committed
// contracts stay byte-stable across Effect releases; both spellings build the same checks.
// String literals and comments pass through untouched.
export function expandSchemaShorthands(code: string): string {
  const expandCode = (segment: string) =>
    segment
      .replace(
        /Schema\.Int(?![\w$])/g,
        'Schema.Number.check(Schema.isInt().annotate({ "expected": "an integer" }))',
      )
      .replace(
        /Schema\.Finite(?![\w$])/g,
        'Schema.Number.check(Schema.isFinite().annotate({ "expected": "a finite number" }))',
      )
      .replace(/new globalThis\.RegExp\(/g, "new RegExp(");
  return codeSegments(code)
    .map((segment) => (segment.opaque ? segment.text : expandCode(segment.text)))
    .join("");
}

type CodeSegment = { readonly text: string; readonly opaque: boolean };

// Splits generated code into code segments and the string, template, and comment literals between them.
function codeSegments(code: string): Array<CodeSegment> {
  const opaque =
    /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  const segments: Array<CodeSegment> = [];
  let last = 0;
  for (const match of code.matchAll(opaque)) {
    segments.push(
      { text: code.slice(last, match.index), opaque: false },
      { text: match[0], opaque: true },
    );
    last = match.index + match[0].length;
  }
  segments.push({ text: code.slice(last), opaque: false });
  return segments;
}

// oxfmt is superlinear on long single-line objects but keeps an object expanded when its source
// breaks after `{`. Effect codegen prints objects compactly, so one this wide cannot fit the print
// width and the hint leaves the formatted output unchanged.
const WIDE_OBJECT_LITERAL_LENGTH = 200;

function breakWideObjectLiterals(code: string): string {
  const opens: Array<number> = [];
  const breaks: Array<number> = [];
  let offset = 0;
  for (const segment of codeSegments(code)) {
    if (!segment.opaque) {
      for (let index = 0; index < segment.text.length; index += 1) {
        const char = segment.text[index];
        if (char === "{") {
          opens.push(offset + index);
        } else if (char === "}") {
          const open = opens.pop();
          if (
            open !== undefined &&
            offset + index - open >= WIDE_OBJECT_LITERAL_LENGTH &&
            code[open + 1] === " "
          ) {
            breaks.push(open + 1);
          }
        }
      }
    }
    offset += segment.text.length;
  }
  breaks.sort((left, right) => left - right);
  let result = "";
  let last = 0;
  for (const position of breaks) {
    result += code.slice(last, position) + "\n";
    last = position + 1;
  }
  return result + code.slice(last);
}

function replaceOpenStringCode(code: string): string {
  return code.replace(
    new RegExp(
      `Schema\\.String\\.annotate\\(\\{\\s*"format":\\s*"${OPEN_STRING_FORMAT}"\\s*\\}\\)`,
      "g",
    ),
    "OpenString",
  );
}

function normalizeJsonSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeJsonSchemaValue);
  }
  return isRecord(value) ? normalizeNullableJsonSchema(value) : value;
}

export function normalizeNullableJsonSchema(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  const normalized: JsonSchema.JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    normalized[key] = normalizeJsonSchemaValue(value);
  }

  const type = normalized.type;
  if (!Array.isArray(type) || !type.includes("null")) {
    return normalized;
  }

  if (Array.isArray(normalized.enum) && normalized.enum.includes(null)) {
    return normalized;
  }

  const nonNullTypes = type.filter((entry) => entry !== "null");
  if (nonNullTypes.length === 0) {
    return { type: "null" };
  }
  const nonNullSchema = { ...normalized };
  delete nonNullSchema.type;
  return {
    anyOf: [
      {
        ...nonNullSchema,
        type: nonNullTypes.length === 1 ? nonNullTypes[0] : nonNullTypes,
      },
      { type: "null" },
    ],
  };
}

function resolveSchema(document: OpenApiDocument, schema: OpenApiSchema): OpenApiSchema {
  if (schema.$ref) {
    const prefix = "#/components/schemas/";
    if (!schema.$ref.startsWith(prefix)) {
      throw new Error(`Unsupported schema ref: ${schema.$ref}`);
    }
    const name = schema.$ref.slice(prefix.length);
    const target = document.components?.schemas?.[name];
    if (!target) {
      throw new Error(`Missing schema ref: ${schema.$ref}`);
    }
    return resolveSchema(document, target);
  }

  if (schema.allOf && schema.allOf.length > 0) {
    const shapes = schema.allOf
      .map((member) => getObjectShape(document, member))
      .filter((shape): shape is ObjectShape => shape !== undefined);

    if (shapes.length > 0) {
      const properties: Record<string, OpenApiSchema> = {};
      const required = new Set<string>();
      for (const shape of shapes) {
        Object.assign(properties, shape.properties);
        for (const key of shape.required) {
          required.add(key);
        }
      }
      return {
        type: "object",
        properties,
        required: [...required],
        nullable: schema.nullable,
        description: schema.description,
      };
    }
  }

  return sanitizeOpenApiSchema(schema);
}

export function normalizeQueryParameterSchema(
  parameter: OpenApiParameter,
  schema: OpenApiSchema,
): OpenApiSchema {
  const acceptsBoolean =
    schema.type === "string" &&
    (typeof parameter.schema?.example === "boolean" ||
      /\bboolean string\b/iu.test(parameter.description ?? "") ||
      /\bif (?:true|false)\b/iu.test(parameter.description ?? ""));

  return acceptsBoolean ? { anyOf: [schema, { type: "boolean" }] } : schema;
}

function getObjectShape(document: OpenApiDocument, schema: OpenApiSchema): ObjectShape | undefined {
  const resolved = resolveSchema(document, schema);
  if (resolved.type === "object" || resolved.properties !== undefined) {
    return {
      properties: resolved.properties ?? {},
      required: new Set(resolved.required ?? []),
    };
  }
}

function getRequestBodyDefinition(
  document: OpenApiDocument,
  operation: OpenApiOperation,
): {
  readonly body: RequestBodyDefinition;
  readonly schema: OpenApiSchema;
} {
  const content = operation.requestBody?.content ?? {};

  for (const contentType of [
    "application/vnd.denoland.eszip",
    "multipart/form-data",
    "application/x-www-form-urlencoded",
  ] as const) {
    const bodySchema = content[contentType]?.schema;
    if (bodySchema) {
      return {
        body: {
          kind: "body",
          contentType,
          field: "body",
        },
        schema: resolveSchema(document, bodySchema),
      };
    }
  }

  const jsonSchema = content["application/json"]?.schema;
  if (jsonSchema) {
    const shape = getObjectShape(document, jsonSchema);
    if (shape) {
      return {
        body: {
          kind: "json",
          contentType: "application/json",
          fields: Object.keys(shape.properties),
        },
        schema: resolveSchema(document, jsonSchema),
      };
    }
    return {
      body: {
        kind: "body",
        contentType: "application/json",
        field: "body",
      },
      schema: resolveSchema(document, jsonSchema),
    };
  }

  return {
    body: { kind: "none" },
    schema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  };
}

function getResponseDefinition(
  document: OpenApiDocument,
  operation: OpenApiOperation,
): {
  readonly response: ResponseDefinition;
  readonly schema?: OpenApiSchema;
} {
  const entries = Object.entries(operation.responses ?? {}).sort(([left], [right]) => {
    if (left === "default") return 1;
    if (right === "default") return -1;
    return Number(left) - Number(right);
  });

  for (const [status, response] of entries) {
    if (status !== "default" && !status.startsWith("2")) {
      continue;
    }

    const jsonSchema = response.content?.["application/json"]?.schema;
    if (jsonSchema) {
      return {
        response: { kind: "json" },
        schema: resolveSchema(document, jsonSchema),
      };
    }

    const textSchema = response.content?.["text/plain"]?.schema;
    if (textSchema) {
      return {
        response: { kind: "text" },
        schema: resolveSchema(document, textSchema),
      };
    }

    if (response.content === undefined) {
      return {
        response: { kind: "void" },
      };
    }
  }

  return {
    response: { kind: "void" },
  };
}

function buildCombinedInputSchema(
  document: OpenApiDocument,
  operation: OpenApiOperation,
  requestBody: RequestBodyDefinition,
  requestBodySchema: OpenApiSchema,
): OpenApiSchema {
  const properties: Record<string, OpenApiSchema> = {};
  const required = new Set<string>();

  for (const parameter of operation.parameters ?? []) {
    if (parameter.in === "cookie" || parameter.schema === undefined) {
      continue;
    }
    const schema = resolveSchema(document, parameter.schema);
    properties[parameter.name] =
      parameter.in === "query" ? normalizeQueryParameterSchema(parameter, schema) : schema;
    if (parameter.required === true) {
      required.add(parameter.name);
    }
  }

  if (requestBody.kind === "json") {
    const shape = getObjectShape(document, requestBodySchema);
    if (shape) {
      Object.assign(properties, shape.properties);
      for (const key of shape.required) {
        required.add(key);
      }
    }
  } else if (requestBody.kind === "body") {
    properties.body = requestBodySchema;
    if (operation.requestBody?.required === true) {
      required.add("body");
    }
  }

  return {
    type: "object",
    properties,
    required: [...required],
    additionalProperties: false,
  };
}

// The version namespace is derived from the path (not the operationId) so
// that `/v2/...` routes land in `api.v2` regardless of how their operationId
// happens to be spelled in the upstream spec.
export function operationVersionFromPath(path: string): string {
  const version = path.split("/")[1];
  if (version === undefined || !/^v\d+$/u.test(version)) {
    throw new Error(`Expected a version-prefixed path, got ${path}`);
  }
  return version;
}

// Strips a leading version prefix (e.g. `v1`/`V2`) from a camelized operation
// name and lowercases the next character, so `v2GetProjectConfig` becomes
// `getProjectConfig`. Names without a prefix are returned unchanged — the path,
// not the operationId, is the authority on version.
export function operationMethodName(operationName: string): string {
  const match = /^([vV]\d+)(.*)$/u.exec(operationName);
  if (!match) {
    return operationName;
  }

  const methodBase = match[2];
  if (methodBase === undefined || methodBase.length === 0) {
    return operationName;
  }

  const first = methodBase.slice(0, 1).toLowerCase();
  return `${first}${methodBase.slice(1)}`;
}

// A version prefix on the operationId is optional, but when present must agree
// with the path-derived version, or the generated namespace and the SDK method
// name would imply different API versions for the same operation.
function assertOperationVersionAgreement(operation: {
  readonly operationId: string;
  readonly operationName: string;
  readonly path: string;
  readonly version: string;
}): void {
  const match = /^[vV]\d+/u.exec(operation.operationName);
  if (!match) {
    return;
  }

  const operationNameVersion = match[0].toLowerCase();
  if (operationNameVersion !== operation.version) {
    throw new Error(
      `Operation "${operation.operationId}" at path "${operation.path}" has operationId version "${operationNameVersion}" that disagrees with the path-derived version "${operation.version}"`,
    );
  }
}

function assertUniqueOperations(operations: ReadonlyArray<OperationDefinition>): void {
  const byNamespaceMethod = new Map<string, OperationDefinition>();
  const byOperationName = new Map<string, OperationDefinition>();
  const bySchemaBase = new Map<string, OperationDefinition>();

  for (const operation of operations) {
    const namespaceMethod = `${operation.version}.${operation.methodName}`;
    const existingNamespaceMethod = byNamespaceMethod.get(namespaceMethod);
    if (existingNamespaceMethod) {
      throw new Error(
        `Duplicate namespace method "${namespaceMethod}": "${existingNamespaceMethod.operationId}" (${existingNamespaceMethod.method} ${existingNamespaceMethod.path}) collides with "${operation.operationId}" (${operation.method} ${operation.path})`,
      );
    }
    byNamespaceMethod.set(namespaceMethod, operation);

    const existingOperationName = byOperationName.get(operation.operationName);
    if (existingOperationName) {
      throw new Error(
        `Duplicate operation name "${operation.operationName}": "${existingOperationName.operationId}" (${existingOperationName.method} ${existingOperationName.path}) collides with "${operation.operationId}" (${operation.method} ${operation.path})`,
      );
    }
    byOperationName.set(operation.operationName, operation);

    const existingSchemaBase = bySchemaBase.get(operation.schemaBase);
    if (existingSchemaBase) {
      throw new Error(
        `Duplicate schema base "${operation.schemaBase}": "${existingSchemaBase.operationId}" (${existingSchemaBase.method} ${existingSchemaBase.path}) collides with "${operation.operationId}" (${operation.method} ${operation.path})`,
      );
    }
    bySchemaBase.set(operation.schemaBase, operation);
  }
}

export function extractOperations(document: OpenApiDocument): ReadonlyArray<OperationDefinition> {
  const operations: Array<OperationDefinition> = [];

  for (const [pathName, pathItem] of Object.entries(document.paths)) {
    for (const method of httpMethodOrder) {
      const operation = pathItem[method];
      if (!operation?.operationId) {
        continue;
      }

      const { body, schema: requestBodySchema } = getRequestBodyDefinition(document, operation);
      const { response, schema: outputSchema } = getResponseDefinition(document, operation);
      const schemaBase = identifier(operation.operationId);
      const description = operation.description?.trim() || operation.summary?.trim() || schemaBase;
      const operationName = camelize(operation.operationId);
      const version = operationVersionFromPath(pathName);
      const methodName = operationMethodName(operationName);

      assertOperationVersionAgreement({
        operationId: operation.operationId,
        operationName,
        path: pathName,
        version,
      });

      operations.push({
        operationId: operation.operationId,
        operationName,
        schemaBase,
        method: httpMethods[method],
        path: pathName,
        version,
        methodName,
        description,
        pathParams: (operation.parameters ?? [])
          .filter((parameter) => parameter.in === "path")
          .map((parameter) => parameter.name),
        queryParams: (operation.parameters ?? [])
          .filter((parameter) => parameter.in === "query")
          .map((parameter) => parameter.name),
        headerParams: (operation.parameters ?? [])
          .filter((parameter) => parameter.in === "header")
          .map((parameter) => parameter.name),
        requestBody: body,
        response,
        inputSchemaName: `${schemaBase}Input`,
        outputSchemaName: `${schemaBase}Output`,
        inputSchema: buildCombinedInputSchema(document, operation, body, requestBodySchema),
        outputSchema,
      });
    }
  }

  const sortedOperations = operations.sort((left, right) =>
    left.operationId.localeCompare(right.operationId),
  );
  assertUniqueOperations(sortedOperations);
  return sortedOperations;
}

function renderSchemaSource(
  document: OpenApiDocument,
  operations: ReadonlyArray<OperationDefinition>,
): string {
  const schemaEntries = operations.flatMap((operation) => {
    const entries: Array<{
      readonly name: string;
      readonly schema: OpenApiSchema;
      readonly isOutput: boolean;
    }> = [
      {
        name: operation.inputSchemaName,
        schema: operation.inputSchema,
        isOutput: false,
      },
    ];

    if (operation.response.kind !== "void" && operation.outputSchema) {
      entries.push({
        name: operation.outputSchemaName,
        schema: operation.outputSchema,
        isOutput: true,
      });
    }

    return entries;
  });

  const components = document.components?.schemas ?? {};
  const openEnumComponents = outputEnumComponents(components, operations);
  const definitions = Object.fromEntries(
    Object.entries(components).map(([name, schema]) => [
      name,
      normalizeNullableJsonSchema(
        convertSchemaToDraft2020(schema, { openEnums: openEnumComponents.has(name) }),
      ),
    ]),
  );

  const nameMap = schemaEntries.map((entry) => entry.name);
  const schemas = schemaEntries.map((entry) =>
    normalizeNullableJsonSchema(
      convertSchemaToDraft2020(entry.schema, { openEnums: entry.isOutput }),
    ),
  );

  if (!Arr.isArrayNonEmpty(schemas)) {
    return "";
  }

  const importedSchemas = SchemaRepresentation.fromJsonSchemaMultiDocument(
    {
      dialect: "draft-2020-12",
      definitions,
      schemas,
    },
    {
      patterns: "apply",
      onEnter(schema) {
        const next = { ...schema };
        // Bare object schemas stay open; declared-property shapes are closed.
        if (
          next.type === "object" &&
          next.properties !== undefined &&
          next.additionalProperties === undefined
        ) {
          next.additionalProperties = false;
        }
        return next;
      },
    },
  );

  const { representations, references } = SchemaRepresentation.toRepresentations(
    Arr.map(importedSchemas, (schema) => schema.ast),
  );
  const module = new Codegen.Module();
  module.provideImport({
    module: "effect/Schema",
    kind: "Namespace",
    imported: "*",
    local: "Schema",
    typeOnly: false,
    attributes: "",
  });
  const operationBindings = new Set<Codegen.Binding>(
    module
      .addSchemas(
        Object.fromEntries(nameMap.map((name, index) => [name, representations[index]!])),
        { references },
      )
      .values(),
  );
  const hasBinaryInputs = operations.some((operation) =>
    containsBinarySchema(operation.inputSchema),
  );

  const finalizeCode = (code: string): string => {
    const withOpenStrings = replaceOpenStringCode(expandSchemaShorthands(code));
    return breakWideObjectLiterals(
      hasBinaryInputs ? replaceBinarySchemaCode(withOpenStrings) : withOpenStrings,
    );
  };

  // The type alias is only needed where the runtime schema suspends on itself.
  const renderDeclaration = ({
    binding,
    fragments,
  }: {
    readonly binding: Codegen.Binding;
    readonly fragments: ReadonlyArray<string>;
  }) => {
    const runtime = fragments.find((fragment) => fragment.startsWith("export const "))!;
    return (runtime.includes("Schema.suspend(") ? fragments : [runtime])
      .map((fragment) => {
        const code = finalizeCode(fragment);
        if (fragment !== runtime || !operationBindings.has(binding)) return code;
        const prefix = `export const ${binding.preferredName} = `;
        if (!code.startsWith(prefix)) {
          throw new Error("Expected an exported operation schema declaration");
        }
        const name = binding.preferredName;
        return `const get${name} = /* @__PURE__ */ lazySchema(() => ${code.slice(prefix.length)});\nexport const ${name} = /* @__PURE__ */ get${name}();`;
      })
      .join("\n");
  };

  const { declarations } = module.finalize();
  const componentDeclarations = declarations.filter(
    ({ binding }) => !operationBindings.has(binding),
  );
  const operationDeclarations = declarations.filter(({ binding }) =>
    operationBindings.has(binding),
  );

  const parts: Array<string> = [];
  if (componentDeclarations.length > 0) {
    parts.push("// definitions", ...componentDeclarations.map(renderDeclaration));
  }

  if (hasBinaryInputs) {
    parts.push("// binary input helpers");
    parts.push(
      'export const BinaryInput = Schema.Union([Schema.Uint8Array, Schema.instanceOf(globalThis.ArrayBuffer, { expected: "ArrayBuffer" }), Schema.instanceOf(globalThis.Blob, { expected: "Blob" })])',
    );
  }

  if (operationDeclarations.length > 0) {
    parts.push("// operation schemas");
    parts.push(
      "const lazySchema = <A>(make: () => A): (() => A) => { let cached: A | undefined; return () => (cached ??= make()); };",
      "// PURE lets Bun discard unused lazy factories and named schemas when importing a single operation schema.",
    );
    parts.push(...operationDeclarations.map(renderDeclaration));
  }

  for (const operation of operations) {
    if (operation.response.kind === "void") {
      parts.push(`export const ${operation.outputSchemaName} = Schema.Void`);
    }
  }

  // `string & {}` keeps the literal members of a widened enum visible to autocomplete.
  if (parts.some((part) => /\bOpenString\b/u.test(part))) {
    parts.unshift(
      "// open string helper",
      'export const OpenString = Schema.declare((value: unknown): value is string & {} => typeof value === "string")',
    );
  }

  return parts.join("\n") + "\n";
}

function renderRequestBody(definition: RequestBodyDefinition): string {
  if (definition.kind === "none") {
    return '{ kind: "none" }';
  }
  if (definition.kind === "json") {
    return `{ kind: "json", contentType: "application/json", fields: ${JSON.stringify(definition.fields)} }`;
  }
  return `{ kind: "body", contentType: ${JSON.stringify(definition.contentType)}, field: "body" }`;
}

function renderResponse(definition: ResponseDefinition): string {
  return `{ kind: ${JSON.stringify(definition.kind)} }`;
}

export function renderContracts(
  document: OpenApiDocument,
  operations: ReadonlyArray<OperationDefinition>,
): string {
  const schemaSource = renderSchemaSource(document, operations);
  const openApiOperationIdMapSource = operations
    .map(
      (operation) =>
        `  ${JSON.stringify(operation.operationId)}: ${JSON.stringify(operation.operationName)},`,
    )
    .join("\n");
  const definitionsSource = operations
    .map((operation) => {
      return `  ${JSON.stringify(operation.operationName)}: {
    id: ${JSON.stringify(operation.operationName)},
    description: ${JSON.stringify(operation.description)},
    method: ${JSON.stringify(operation.method)},
    path: ${JSON.stringify(operation.path)},
    pathParams: ${JSON.stringify(operation.pathParams)},
    queryParams: ${JSON.stringify(operation.queryParams)},
    headerParams: ${JSON.stringify(operation.headerParams)},
    requestBody: ${renderRequestBody(operation.requestBody)},
    response: ${renderResponse(operation.response)},
    get inputSchema() { return get${operation.inputSchemaName}(); },
    get outputSchema() { return ${operation.response.kind === "void" ? operation.outputSchemaName : `get${operation.outputSchemaName}()`}; },
  },`;
    })
    .join("\n");

  return `import * as Schema from "effect/Schema";

${schemaSource}
export const openApiOperationIdMap = {
${openApiOperationIdMapSource}
} as const;

export const operationDefinitions = {
${definitionsSource}
} as const;

export type OpenApiOperationId = keyof typeof openApiOperationIdMap;
export type OperationId = keyof typeof operationDefinitions;
export type OperationDefinition<Id extends OperationId = OperationId> = (typeof operationDefinitions)[Id];
export type OperationInput<Id extends OperationId> = typeof operationDefinitions[Id]["inputSchema"]["Type"];
export type OperationOutput<Id extends OperationId> = typeof operationDefinitions[Id]["outputSchema"]["Type"];
export type JsonOperationDefinition<Id extends OperationId = OperationId> = Extract<
  OperationDefinition<Id>,
  { readonly response: { readonly kind: "json" } }
>;
export type TextOperationDefinition<Id extends OperationId = OperationId> = Extract<
  OperationDefinition<Id>,
  { readonly response: { readonly kind: "text" } }
>;
export type VoidOperationDefinition<Id extends OperationId = OperationId> = Extract<
  OperationDefinition<Id>,
  { readonly response: { readonly kind: "void" } }
>;
`;
}

export function renderEffectClient(operations: ReadonlyArray<OperationDefinition>): string {
  const versionedOperations = new Map<string, Array<OperationDefinition>>();
  for (const operation of operations) {
    const group = versionedOperations.get(operation.version);
    if (group === undefined) {
      versionedOperations.set(operation.version, [operation]);
    } else {
      group.push(operation);
    }
  }

  const versionedOperationsSource = [...versionedOperations.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([version, groupedOperations]) => {
      const methods = groupedOperations
        .map((operation) => {
          const { methodName } = operation;
          const isEmptyInput =
            operation.inputSchema.type === "object" &&
            Object.keys(operation.inputSchema.properties ?? {}).length === 0;
          const inputParameter = isEmptyInput
            ? "_input: Record<string, never> = {}"
            : `input: typeof operationDefinitions.${operation.operationName}.inputSchema.Type`;
          const inputExpression = isEmptyInput ? "{}" : "input";

          return `    ${methodName}: (
      ${inputParameter},
      options?: SupabaseApiRequestOptions,
    ): Effect.Effect<typeof operationDefinitions.${operation.operationName}.outputSchema.Type, SupabaseApiError, SupabaseApiClient> =>
      Effect.gen(function* () {
        const client = yield* SupabaseApiClient;
        return yield* client.execute<${JSON.stringify(operation.operationName)}>(
          operationDefinitions.${operation.operationName},
          ${inputExpression},
          options,
        );
      }),`;
        })
        .join("\n");

      return `  ${version}: {
${methods}
  },`;
    })
    .join("\n");

  return `import { Effect } from "effect";

import type { SupabaseApiError, SupabaseApiRequestOptions } from "../internal/client.ts";
import { SupabaseApiClient } from "../internal/client.ts";
import { operationDefinitions } from "./contracts.ts";

export const versionedEffectOperations = {
${versionedOperationsSource}
} as const;

export type GeneratedEffectOperations = typeof versionedEffectOperations;
`;
}

export function renderPermissions(document: OpenApiDocument): string {
  const rows: Array<string> = [];
  for (const pathItem of Object.values(document.paths)) {
    for (const method of httpMethodOrder) {
      const operation = pathItem[method];
      if (!operation?.operationId) continue;
      const fga = operation["x-fga-permissions"] ?? [];
      const oauthScope = operation["x-oauth-scope"];
      rows.push(
        `  ${JSON.stringify(operation.operationId)}: { fga: ${JSON.stringify(fga)}${
          oauthScope === undefined ? "" : `, oauthScope: ${JSON.stringify(oauthScope)}`
        } },`,
      );
    }
  }
  return `/** Token permissions an operation declares in the API spec. */
export interface OperationPermissions {
  /** Alternative permission sets: a token needs every permission in at least one set. */
  readonly fga: ReadonlyArray<ReadonlyArray<string>>;
  /** OAuth scope for the operation; absent when OAuth tokens cannot call it yet. */
  readonly oauthScope?: string;
}

/** Permissions keyed by OpenAPI operation id. */
export const operationPermissions: Readonly<Record<string, OperationPermissions>> = {
${rows.join("\n")}
};
`;
}

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

export const renderOpenApiJson = (document: unknown) =>
  Effect.map(encodePrettyJson(document), (json) => `${json}\n`);

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const specJson = yield* renderOpenApiJson(yield* buildOpenApiSpec());
  const document = yield* generationStep(() => parseSpec(specJson));
  const operations = yield* generationStep(() => extractOperations(document));

  const contracts = yield* generationStep(() => renderContracts(document, operations));
  const effectClient = yield* generationStep(() => renderEffectClient(operations));
  const permissions = yield* generationStep(() => renderPermissions(document));

  yield* fs.remove(generatedDir, { recursive: true, force: true });
  yield* fs.makeDirectory(generatedDir, { recursive: true });

  yield* fs.writeFileString(path.join(generatedDir, "contracts.ts"), contracts);
  yield* fs.writeFileString(path.join(generatedDir, "effect-client.ts"), effectClient);
  yield* fs.writeFileString(path.join(generatedDir, "permissions.ts"), permissions);
  yield* fs.writeFileString(path.join(generatedDir, "openapi.json"), specJson);

  yield* Console.log(`Generated ${operations.length} API operations in ${generatedDir}`);
});

if (import.meta.main) {
  await Effect.runPromise(
    main.pipe(
      /* Crash with the step's original error so the uncaught report names it, not the wrapper. */
      Effect.catchTags({
        GenerateError: (error) => Effect.die(error.cause),
        OpenApiSpecError: (error) => Effect.die(error.cause ?? error),
        PlatformError: (error) => Effect.die(error.cause ?? error),
      }),
      Effect.provide(NodeServices.layer),
    ),
  );
}
