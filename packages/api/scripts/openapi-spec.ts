import { fileURLToPath } from "node:url";

import { Console, Effect, FileSystem, Schema } from "effect";

export const OPENAPI_UPSTREAM_PATH = fileURLToPath(
  new URL("openapi-upstream.json", import.meta.url),
);
const OPENAPI_OVERRIDES_PATH = fileURLToPath(new URL("openapi-overrides.json", import.meta.url));

const HTTP_METHOD_KEYS = ["get", "post", "put", "patch", "delete", "head"] as const;

export type OpenApiDocument = {
  readonly [key: string]: unknown;
  readonly paths: Record<string, unknown>;
  readonly components?: {
    readonly schemas?: Record<string, unknown>;
  };
};

type JsonPatchOperation = (
  | {
      readonly op: "add" | "test" | "replace";
      readonly path: string;
      readonly value: unknown;
    }
  | {
      readonly op: "remove";
      readonly path: string;
    }
) & {
  readonly $comment?: unknown;
};

class OpenApiSpecError extends Schema.TaggedError<
  OpenApiSpecError,
  { readonly brand: unique symbol }
>()("OpenApiSpecError", { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

const specStep = <A>(step: () => A) =>
  Effect.try({
    try: step,
    catch: (cause) =>
      new OpenApiSpecError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function jsonPointerSegments(pointer: string): ReadonlyArray<string> {
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new Error(`Invalid JSON pointer ${JSON.stringify(pointer)}.`);
  }
  return pointer.slice(1).split("/").map(unescapeJsonPointerSegment);
}

function pointerFromSegments(segments: ReadonlyArray<string>): string {
  return segments.map((segment) => `/${segment.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

function getJsonPointerValue(document: unknown, pointer: string): unknown {
  let current = document;
  for (const segment of jsonPointerSegments(pointer)) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
      }
      current = current[index];
    } else if (isRecord(current) && segment in current) {
      current = current[segment];
    } else {
      throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
    }
  }
  return current;
}

function replaceJsonPointerValue(document: unknown, pointer: string, value: unknown): void {
  const segments = jsonPointerSegments(pointer);
  if (segments.length === 0) {
    throw new Error("Replacing the document root is not supported.");
  }

  const parent = getJsonPointerValue(document, pointerFromSegments(segments.slice(0, -1)));

  const key = segments[segments.length - 1]!;
  if (Array.isArray(parent)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
      throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
    }
    parent[index] = value;
    return;
  }

  if (!isRecord(parent) || !(key in parent)) {
    throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
  }
  parent[key] = value;
}

function addJsonPointerValue(document: unknown, pointer: string, value: unknown): void {
  const segments = jsonPointerSegments(pointer);
  if (segments.length === 0) {
    throw new Error("Adding the document root is not supported.");
  }

  const parent = getJsonPointerValue(document, pointerFromSegments(segments.slice(0, -1)));

  const key = segments[segments.length - 1]!;
  if (Array.isArray(parent)) {
    const index = key === "-" ? parent.length : Number(key);
    if (!Number.isInteger(index) || index < 0 || index > parent.length) {
      throw new Error(`JSON pointer ${JSON.stringify(pointer)} cannot be added.`);
    }
    parent.splice(index, 0, value);
    return;
  }

  if (!isRecord(parent) || key in parent) {
    throw new Error(`JSON pointer ${JSON.stringify(pointer)} cannot be added.`);
  }
  parent[key] = value;
}

function removeJsonPointerValue(document: unknown, pointer: string): void {
  const segments = jsonPointerSegments(pointer);
  if (segments.length === 0) {
    throw new Error("Removing the document root is not supported.");
  }

  const parent = getJsonPointerValue(document, pointerFromSegments(segments.slice(0, -1)));
  const key = segments[segments.length - 1]!;
  if (Array.isArray(parent)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
      throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
    }
    parent.splice(index, 1);
    return;
  }

  if (!isRecord(parent) || !(key in parent)) {
    throw new Error(`JSON pointer ${JSON.stringify(pointer)} does not exist.`);
  }
  delete parent[key];
}

function assertJsonPatchOperation(value: unknown): asserts value is JsonPatchOperation {
  if (!isRecord(value)) {
    throw new Error("OpenAPI override entry must be an object.");
  }
  if (
    value.op !== "add" &&
    value.op !== "test" &&
    value.op !== "replace" &&
    value.op !== "remove"
  ) {
    throw new Error("OpenAPI overrides only support add, test, replace and remove operations.");
  }
  if (typeof value.path !== "string") {
    throw new Error("OpenAPI override path must be a string.");
  }
  if (value.op === "remove") {
    if ("value" in value) {
      throw new Error("OpenAPI remove overrides must not include a value.");
    }
    return;
  }
  if (!("value" in value)) {
    throw new Error("OpenAPI override value is required.");
  }
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => valuesEqual(entry, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    return (
      leftKeys.length === Object.keys(right).length &&
      leftKeys.every((key) => key in right && valuesEqual(left[key], right[key]))
    );
  }
  return left === right;
}

export function applyOpenApiOverrides(
  document: OpenApiDocument,
  overrides: ReadonlyArray<unknown>,
): OpenApiDocument {
  for (const override of overrides) {
    assertJsonPatchOperation(override);
    if (override.op === "test") {
      const actual = getJsonPointerValue(document, override.path);
      if (!valuesEqual(actual, override.value)) {
        throw new Error(
          `OpenAPI override test failed at ${override.path}: expected ${JSON.stringify(override.value)}, got ${JSON.stringify(actual)}.`,
        );
      }
      continue;
    }
    if (override.op === "add") {
      addJsonPointerValue(document, override.path, override.value);
      continue;
    }
    if (override.op === "remove") {
      removeJsonPointerValue(document, override.path);
      continue;
    }
    if (valuesEqual(getJsonPointerValue(document, override.path), override.value)) {
      throw new Error(
        `OpenAPI override replace at ${override.path} is redundant: upstream already has ${JSON.stringify(override.value)}.`,
      );
    }
    replaceJsonPointerValue(document, override.path, override.value);
  }
  return document;
}

function hasComment(override: JsonPatchOperation): boolean {
  return typeof override.$comment === "string" && override.$comment.trim().length > 0;
}

/**
 * Validates the override list's structure: every `replace` is guarded by a `test` on the same
 * path directly before it, and every test+replace pair or standalone entry explains its upstream
 * cause in a `$comment`.
 */
export function parseOpenApiOverrides(parsed: unknown): ReadonlyArray<JsonPatchOperation> {
  if (!Array.isArray(parsed)) {
    throw new Error("OpenAPI overrides file must contain a JSON Patch array.");
  }
  const entries: Array<JsonPatchOperation> = [];
  for (const override of parsed) {
    assertJsonPatchOperation(override);
    entries.push(override);
  }

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const next = entries[index + 1];
    const isGuardedPair = entry.op === "test" && next?.op === "replace" && next.path === entry.path;
    if (entry.op === "replace") {
      throw new Error(
        `OpenAPI override replace at ${entry.path} must be directly preceded by a test on the same path.`,
      );
    }
    if (!hasComment(entry) && !(isGuardedPair && hasComment(next))) {
      throw new Error(`OpenAPI override ${entry.op} at ${entry.path} needs a $comment.`);
    }
    if (isGuardedPair) {
      index++;
    }
  }
  return entries;
}

const loadOpenApiOverrides = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const source = utf8.decode(yield* fs.readFile(OPENAPI_OVERRIDES_PATH));
  return yield* specStep(() => parseOpenApiOverrides(JSON.parse(source)));
});

export function assertOpenApiDocument(document: unknown): asserts document is OpenApiDocument {
  if (!isRecord(document) || !isRecord(document.paths)) {
    throw new Error("Expected an OpenAPI document with a paths object.");
  }
}

export const assertMergedOpenApiDocument = Effect.fnUntraced(function* (document: OpenApiDocument) {
  const operationClaims = new Map<string, Array<string>>();

  for (const [pathKey, pathValue] of Object.entries(document.paths)) {
    if (!isRecord(pathValue)) {
      continue;
    }
    for (const method of HTTP_METHOD_KEYS) {
      const operation = pathValue[method];
      if (!isRecord(operation)) {
        continue;
      }

      const label = `${method.toUpperCase()} ${pathKey}`;
      const operationId = operation.operationId;
      if (typeof operationId !== "string" || operationId.length === 0) {
        // generate.ts silently skips operations without an operationId; the
        // documented escape hatch is adding a "remove" override for the path.
        yield* Console.warn(
          `OpenAPI operation ${label} has no operationId; generate.ts will skip it.`,
        );
        continue;
      }

      const claims = operationClaims.get(operationId);
      if (claims === undefined) {
        operationClaims.set(operationId, [label]);
      } else {
        claims.push(label);
      }

      const versionPrefixMatch = /^(v\d+)-/i.exec(operationId);
      if (versionPrefixMatch) {
        const prefix = versionPrefixMatch[1]!.toLowerCase();
        const leadingSegment = pathKey.split("/")[1]?.toLowerCase();
        if (leadingSegment !== prefix) {
          return yield* new OpenApiSpecError({
            message: `OpenAPI operationId ${yield* encodeJson(operationId)} for ${label} has version prefix ${yield* encodeJson(prefix)} that does not match the path's leading segment ${yield* encodeJson(leadingSegment ?? "")}.`,
          });
        }
      }
    }
  }

  for (const [operationId, claims] of operationClaims) {
    if (claims.length > 1) {
      return yield* new OpenApiSpecError({
        message: `Duplicate OpenAPI operationId ${yield* encodeJson(operationId)} claimed by: ${claims.join(", ")}.`,
      });
    }
  }
});

/** Builds the generator's input offline: the committed upstream snapshot with the overrides applied and validated. */
export const buildOpenApiSpec = Effect.fn("OpenApiSpec.build")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const snapshot = utf8.decode(yield* fs.readFile(OPENAPI_UPSTREAM_PATH));
  const document = yield* specStep(() => {
    const parsed: unknown = JSON.parse(snapshot);
    assertOpenApiDocument(parsed);
    return parsed;
  });
  const overrides = yield* loadOpenApiOverrides;
  yield* Effect.annotateCurrentSpan("overrides", overrides.length);
  yield* specStep(() => applyOpenApiOverrides(document, overrides));
  yield* assertMergedOpenApiDocument(document);
  return document;
});
