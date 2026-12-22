import { basename } from "node:path";

import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, test } from "vitest";

import {
  downloadOpenApiSpec,
  mergeOpenApiDocuments,
  resolveOpenApiBaseUrl,
  resolveOpenApiSpecUrl,
  resolveOpenApiSpecUrls,
} from "./download-openapi.ts";

describe("download-openapi", () => {
  test("defaults to the production API spec URL", () => {
    expect(resolveOpenApiSpecUrl(undefined)).toBe("https://api.supabase.com/api/v1-json");
  });

  test("derives the spec URL from SUPABASE_API_URL", () => {
    expect(resolveOpenApiSpecUrl("https://api.supabase.green")).toBe(
      "https://api.supabase.green/api/v1-json",
    );
    expect(resolveOpenApiSpecUrl("https://api.supabase.green/")).toBe(
      "https://api.supabase.green/api/v1-json",
    );
  });

  test("derives the v2 spec URL and still normalizes a trailing slash", () => {
    expect(resolveOpenApiSpecUrl("https://api.supabase.com", "v2")).toBe(
      "https://api.supabase.com/api/v2-json",
    );
    expect(resolveOpenApiSpecUrl("https://api.supabase.com/", "v2")).toBe(
      "https://api.supabase.com/api/v2-json",
    );
  });

  test("resolves both the v1 and v2 spec URLs for a single base URL", () => {
    expect(resolveOpenApiSpecUrls("https://api.supabase.com")).toEqual([
      { version: "v1", url: "https://api.supabase.com/api/v1-json" },
      { version: "v2", url: "https://api.supabase.com/api/v2-json" },
    ]);
  });

  test("resolves the base URL with env > pinned > default precedence", () => {
    expect(
      resolveOpenApiBaseUrl({
        envBaseUrl: "https://env.supabase.com",
        pinnedBaseUrl: "https://pinned.supabase.com",
      }),
    ).toBe("https://env.supabase.com");
    expect(resolveOpenApiBaseUrl({ pinnedBaseUrl: "https://pinned.supabase.com" })).toBe(
      "https://pinned.supabase.com",
    );
    expect(resolveOpenApiBaseUrl({})).toBe("https://api.supabase.com");
  });

  test("merging a single document is an identity for its paths and schemas", () => {
    const document = {
      openapi: "3.0.0",
      info: { title: "Some Title", version: "1.0.0" },
      paths: { "/v1/a": { get: {} } },
      components: { schemas: { Foo: { type: "string" } } },
    };

    const merged = mergeOpenApiDocuments([{ version: "v1", document }]);

    expect(merged.paths).toEqual(document.paths);
    expect(merged.components?.schemas).toEqual(document.components.schemas);
  });

  test("merges v1 and v2 documents, ordering v1 paths before v2 and unioning their schemas", () => {
    const v1Document = {
      openapi: "3.0.0",
      info: { title: "V1 Title", version: "1.0.0" },
      paths: { "/v1/a": { get: {} }, "/v1/b": { get: {} } },
      components: { schemas: { Foo: { type: "string" } } },
    };
    const v2Document = {
      openapi: "3.0.0",
      info: { title: "V2 Title", version: "1.0.0" },
      paths: { "/v2/c": { get: {} } },
      components: { schemas: { Bar: { type: "number" } } },
    };

    const merged = mergeOpenApiDocuments([
      { version: "v1", document: v1Document },
      { version: "v2", document: v2Document },
    ]);

    expect(Object.keys(merged.paths)).toEqual(["/v1/a", "/v1/b", "/v2/c"]);
    expect(merged.components?.schemas).toEqual({
      Foo: { type: "string" },
      Bar: { type: "number" },
    });
    expect(merged.info).toEqual({ title: "Supabase API", version: "1.0.0" });
  });

  test('throws when the documents\' "openapi" versions disagree', () => {
    const v1Document = { openapi: "3.0.0", info: { version: "1.0.0" }, paths: { "/v1/a": {} } };
    const v2Document = { openapi: "3.1.0", info: { version: "1.0.0" }, paths: { "/v2/a": {} } };

    expect(() =>
      mergeOpenApiDocuments([
        { version: "v1", document: v1Document },
        { version: "v2", document: v2Document },
      ]),
    ).toThrow('OpenAPI "openapi" version mismatch between v1 (3.0.0) and v2 (3.1.0).');
  });

  test('throws when the documents\' "info.version" disagree', () => {
    const v1Document = { openapi: "3.0.0", info: { version: "1.0.0" }, paths: { "/v1/a": {} } };
    const v2Document = { openapi: "3.0.0", info: { version: "2.0.0" }, paths: { "/v2/a": {} } };

    expect(() =>
      mergeOpenApiDocuments([
        { version: "v1", document: v1Document },
        { version: "v2", document: v2Document },
      ]),
    ).toThrow('OpenAPI "info.version" mismatch between v1 (1.0.0) and v2 (2.0.0).');
  });

  test("throws when a v2 document contains a path outside the /v2/ namespace", () => {
    const v1Document = { openapi: "3.0.0", info: { version: "1.0.0" }, paths: { "/v1/a": {} } };
    const v2Document = { openapi: "3.0.0", info: { version: "1.0.0" }, paths: { "/v1/foo": {} } };

    expect(() =>
      mergeOpenApiDocuments([
        { version: "v1", document: v1Document },
        { version: "v2", document: v2Document },
      ]),
    ).toThrow('OpenAPI path "/v1/foo" in the v2 document does not start with "/v2/".');
  });

  test("throws when the same path key appears twice across documents", () => {
    // Can only happen when the same declared version is fetched/merged twice,
    // since a document's own version-prefix check would otherwise reject a
    // literal path belonging to a different version before this check runs.
    const firstDocument = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v1/a": { get: {} } },
    };
    const secondDocument = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v1/a": { post: {} } },
    };

    expect(() =>
      mergeOpenApiDocuments([
        { version: "v1", document: firstDocument },
        { version: "v1", document: secondDocument },
      ]),
    ).toThrow('Duplicate OpenAPI path "/v1/a" found in both the v1 and v1 documents.');
  });

  test("dedupes an identical duplicate schema found in both documents", () => {
    const v1Document = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v1/a": {} },
      components: { schemas: { Shared: { type: "string" } } },
    };
    const v2Document = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v2/a": {} },
      components: { schemas: { Shared: { type: "string" } } },
    };

    const merged = mergeOpenApiDocuments([
      { version: "v1", document: v1Document },
      { version: "v2", document: v2Document },
    ]);

    expect(merged.components?.schemas).toEqual({ Shared: { type: "string" } });
  });

  test("throws when two documents disagree on the same schema name", () => {
    const v1Document = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v1/a": {} },
      components: { schemas: { Shared: { type: "string" } } },
    };
    const v2Document = {
      openapi: "3.0.0",
      info: { version: "1.0.0" },
      paths: { "/v2/a": {} },
      components: { schemas: { Shared: { type: "number" } } },
    };

    expect(() =>
      mergeOpenApiDocuments([
        { version: "v1", document: v1Document },
        { version: "v2", document: v2Document },
      ]),
    ).toThrow('Conflicting OpenAPI schema "Shared" found in both the v1 and v2 documents.');
  });

  test("writes the merged upstream documents and the base URL pin, leaving overrides to the offline build", async () => {
    const written = new Map<string, string>();
    const upstream = {
      "/api/v1-json": {
        openapi: "3.0.0",
        info: { title: "V1", version: "1.0.0" },
        servers: [{ url: "https://api.test" }],
        paths: { "/v1/a": { get: { operationId: "v1-a" } } },
      },
      "/api/v2-json": {
        openapi: "3.0.0",
        info: { title: "V2", version: "1.0.0" },
        paths: { "/v2/b": { get: { operationId: "v2-b" } } },
      },
    };
    const httpClient = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(upstream[new URL(request.url).pathname as keyof typeof upstream]),
        ),
      ),
    );

    await Effect.runPromise(
      downloadOpenApiSpec.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              writeFileString: (path, data) => Effect.sync(() => void written.set(path, data)),
            }),
            Layer.succeed(HttpClient.HttpClient, httpClient),
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { SUPABASE_API_URL: "https://api.test/" } }),
            ),
          ),
        ),
      ),
    );

    const files = Object.fromEntries(
      [...written].map(([path, data]) => [basename(path), JSON.parse(data)]),
    );
    expect(Object.keys(files).sort()).toEqual(["openapi-source.json", "openapi-upstream.json"]);
    expect(files["openapi-source.json"]).toEqual({ baseUrl: "https://api.test" });
    expect(files["openapi-upstream.json"]).toEqual({
      openapi: "3.0.0",
      info: { title: "Supabase API", version: "1.0.0" },
      paths: {
        "/v1/a": { get: { operationId: "v1-a" } },
        "/v2/b": { get: { operationId: "v2-b" } },
      },
      components: { schemas: {} },
    });
  });
});
