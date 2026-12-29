#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { Config, ConfigProvider, Console, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { assertOpenApiDocument, OPENAPI_UPSTREAM_PATH, valuesEqual } from "./openapi-spec.ts";
import type { OpenApiDocument } from "./openapi-spec.ts";

const DEFAULT_SUPABASE_API_URL = "https://api.supabase.com";
const OPENAPI_SOURCE_PATH = fileURLToPath(new URL("openapi-source.json", import.meta.url));

const OPENAPI_DOCUMENT_VERSIONS = ["v1", "v2"] as const;
type OpenApiDocumentVersion = (typeof OPENAPI_DOCUMENT_VERSIONS)[number];

type OpenApiSource = {
  readonly baseUrl: string;
};

class OpenApiDownloadError extends Schema.TaggedError<
  OpenApiDownloadError,
  { readonly brand: unique symbol }
>()("OpenApiDownloadError", { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

const downloadStep = <A>(step: () => A) =>
  Effect.try({
    try: step,
    catch: (cause) =>
      new OpenApiDownloadError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function assertOpenApiSource(value: unknown): asserts value is OpenApiSource {
  if (!isRecord(value) || typeof value.baseUrl !== "string") {
    throw new Error('OpenAPI source file must be an object with a string "baseUrl" property.');
  }
}

const loadPinnedBaseUrl = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFile(OPENAPI_SOURCE_PATH).pipe(
    Effect.map((bytes) => Option.some(utf8.decode(bytes))),
    // A missing pin falls through to the default base URL; only a present
    // but malformed pin is an error worth stopping for.
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<string>())),
  );
  if (Option.isNone(raw)) {
    return undefined;
  }
  return yield* downloadStep(() => {
    const parsed = JSON.parse(raw.value);
    assertOpenApiSource(parsed);
    return parsed.baseUrl;
  });
});

const writeOpenApiSource = (baseUrl: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const source: OpenApiSource = { baseUrl };
    yield* fs.writeFileString(OPENAPI_SOURCE_PATH, `${yield* encodePrettyJson(source)}\n`);
  });

export function resolveOpenApiBaseUrl({
  envBaseUrl,
  pinnedBaseUrl,
}: {
  readonly envBaseUrl?: string;
  readonly pinnedBaseUrl?: string;
}): string {
  const baseUrl = envBaseUrl ?? pinnedBaseUrl ?? DEFAULT_SUPABASE_API_URL;
  return baseUrl.replace(/\/+$/, "");
}

export function resolveOpenApiSpecUrl(
  baseUrl: string | undefined,
  version: OpenApiDocumentVersion = "v1",
): string {
  const normalizedBaseUrl = resolveOpenApiBaseUrl({ envBaseUrl: baseUrl });
  return `${normalizedBaseUrl}/api/${version}-json`;
}

export function resolveOpenApiSpecUrls(
  baseUrl?: string,
): ReadonlyArray<{ readonly version: OpenApiDocumentVersion; readonly url: string }> {
  return OPENAPI_DOCUMENT_VERSIONS.map((version) => ({
    version,
    url: resolveOpenApiSpecUrl(baseUrl, version),
  }));
}

function getOpenApiVersion(document: OpenApiDocument): string {
  if (typeof document.openapi !== "string") {
    throw new Error('OpenAPI document is missing an "openapi" version string.');
  }
  return document.openapi;
}

function getInfoVersion(document: OpenApiDocument): string {
  if (!isRecord(document.info) || typeof document.info.version !== "string") {
    throw new Error('OpenAPI document is missing an "info.version" string.');
  }
  return document.info.version;
}

export function mergeOpenApiDocuments(
  documents: ReadonlyArray<{
    readonly version: OpenApiDocumentVersion;
    readonly document: OpenApiDocument;
  }>,
): OpenApiDocument {
  const [firstEntry, ...restEntries] = documents;
  if (firstEntry === undefined) {
    throw new Error("mergeOpenApiDocuments requires at least one document.");
  }

  const openapiVersion = getOpenApiVersion(firstEntry.document);
  for (const entry of restEntries) {
    const entryOpenapiVersion = getOpenApiVersion(entry.document);
    if (entryOpenapiVersion !== openapiVersion) {
      throw new Error(
        `OpenAPI "openapi" version mismatch between ${firstEntry.version} (${openapiVersion}) and ${entry.version} (${entryOpenapiVersion}).`,
      );
    }
  }

  const infoVersion = getInfoVersion(firstEntry.document);
  for (const entry of restEntries) {
    const entryInfoVersion = getInfoVersion(entry.document);
    if (entryInfoVersion !== infoVersion) {
      throw new Error(
        `OpenAPI "info.version" mismatch between ${firstEntry.version} (${infoVersion}) and ${entry.version} (${entryInfoVersion}).`,
      );
    }
  }

  for (const { version, document } of documents) {
    for (const pathKey of Object.keys(document.paths)) {
      if (!pathKey.startsWith(`/${version}/`)) {
        throw new Error(
          `OpenAPI path ${JSON.stringify(pathKey)} in the ${version} document does not start with "/${version}/".`,
        );
      }
    }
  }

  const paths: Record<string, unknown> = {};
  const pathVersions = new Map<string, OpenApiDocumentVersion>();
  for (const { version, document } of documents) {
    for (const [pathKey, pathValue] of Object.entries(document.paths)) {
      const existingVersion = pathVersions.get(pathKey);
      if (existingVersion !== undefined) {
        throw new Error(
          `Duplicate OpenAPI path ${JSON.stringify(pathKey)} found in both the ${existingVersion} and ${version} documents.`,
        );
      }
      pathVersions.set(pathKey, version);
      paths[pathKey] = pathValue;
    }
  }

  const schemas: Record<string, unknown> = {};
  const schemaVersions = new Map<string, OpenApiDocumentVersion>();
  for (const { version, document } of documents) {
    for (const [name, schema] of Object.entries(document.components?.schemas ?? {})) {
      const existingVersion = schemaVersions.get(name);
      if (existingVersion === undefined) {
        schemaVersions.set(name, version);
        schemas[name] = schema;
        continue;
      }
      if (!valuesEqual(schemas[name], schema)) {
        throw new Error(
          `Conflicting OpenAPI schema ${JSON.stringify(name)} found in both the ${existingVersion} and ${version} documents.`,
        );
      }
    }
  }

  // Carries only the keys the generator consumes; upstream extras (`servers`,
  // `tags`, `components.securitySchemes`, …) are dropped so the snapshot never
  // contains keys a regeneration would remove.
  return {
    openapi: openapiVersion,
    info: { title: "Supabase API", version: infoVersion },
    paths,
    components: { schemas },
  };
}

export const downloadOpenApiSpec = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* HttpClient.HttpClient;
  const envBaseUrl = Option.getOrUndefined(yield* Config.option(Config.String("SUPABASE_API_URL")));
  // The pin is consulted only when the environment doesn't override it, so an
  // explicit SUPABASE_API_URL works even when the pin is absent or malformed.
  const pinnedBaseUrl = envBaseUrl === undefined ? yield* loadPinnedBaseUrl : undefined;
  const baseUrl = resolveOpenApiBaseUrl({ envBaseUrl, pinnedBaseUrl });
  yield* Console.log(`Resolved OpenAPI base URL: ${baseUrl}`);

  const documents: Array<{
    readonly version: OpenApiDocumentVersion;
    readonly document: OpenApiDocument;
  }> = [];
  for (const { version, url } of resolveOpenApiSpecUrls(baseUrl)) {
    yield* Console.log(`Fetching ${version} OpenAPI document from ${url}`);
    const response = yield* client.get(url);

    // Hard-fails on a missing document instead of tolerating it: a 404 would
    // silently drop the whole v2 namespace, and the hourly regeneration sync
    // would auto-merge that deletion unnoticed.
    if (response.status < 200 || response.status > 299) {
      return yield* new OpenApiDownloadError({
        message: `Failed to download OpenAPI spec from ${url}: ${response.status}`,
      });
    }

    const body = yield* response.json;
    const document = yield* downloadStep(() => {
      assertOpenApiDocument(body);
      return body;
    });
    documents.push({ version, document });
  }

  const mergedDocument = yield* downloadStep(() => mergeOpenApiDocuments(documents));
  yield* fs.writeFileString(OPENAPI_UPSTREAM_PATH, `${yield* encodePrettyJson(mergedDocument)}\n`);
  yield* writeOpenApiSource(baseUrl);
});

if (import.meta.main) {
  await Effect.runPromise(
    downloadOpenApiSpec.pipe(
      /* Crash with the step's original error so the uncaught report names it, not the wrapper. */
      Effect.catchTags({
        OpenApiDownloadError: (error) => Effect.die(error.cause ?? error),
        HttpClientError: (error) => Effect.die(error.cause ?? error),
        PlatformError: (error) => Effect.die(error.cause ?? error),
      }),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          Layer.succeed(HttpClient.TracerPropagationEnabled, false),
          ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
        ),
      ),
    ),
  );
}
