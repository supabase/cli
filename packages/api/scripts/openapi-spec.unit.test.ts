import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";

import {
  applyOpenApiOverrides,
  assertMergedOpenApiDocument,
  assertOpenApiDocument,
  parseOpenApiOverrides,
} from "./openapi-spec.ts";

describe("openapi-spec", () => {
  test("accepts an OpenAPI-like document with paths", () => {
    expect(() => assertOpenApiDocument({ paths: {} })).not.toThrow();
  });

  test("rejects documents without a paths object", () => {
    expect(() => assertOpenApiDocument({})).toThrow(
      "Expected an OpenAPI document with a paths object.",
    );
  });

  test("applies OpenAPI JSON Patch overrides", () => {
    const samlProperties: Record<string, unknown> = {};
    const document = {
      paths: {},
      components: {
        schemas: {
          ListProvidersResponse: {
            properties: {
              items: {
                items: {
                  properties: {
                    saml: {
                      required: ["id", "entity_id"],
                      properties: samlProperties,
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    applyOpenApiOverrides(document, [
      {
        op: "test",
        path: "/components/schemas/ListProvidersResponse/properties/items/items/properties/saml/required",
        value: ["id", "entity_id"],
      },
      {
        op: "replace",
        path: "/components/schemas/ListProvidersResponse/properties/items/items/properties/saml/required",
        value: ["entity_id"],
      },
      {
        op: "add",
        path: "/components/schemas/ListProvidersResponse/properties/items/items/properties/saml/properties/high_availability",
        value: { type: "boolean" },
      },
    ]);

    const saml =
      document.components.schemas.ListProvidersResponse.properties.items.items.properties.saml;
    expect(saml.required).toEqual(["entity_id"]);
    expect(samlProperties.high_availability).toEqual({ type: "boolean" });
  });

  test("fails when an OpenAPI override test no longer matches", () => {
    expect(() =>
      applyOpenApiOverrides(
        { paths: {}, components: { schemas: { ListProvidersResponse: { required: [] } } } },
        [
          {
            op: "test",
            path: "/components/schemas/ListProvidersResponse/required",
            value: ["items"],
          },
        ],
      ),
    ).toThrow("OpenAPI override test failed");
  });

  test("fails when an OpenAPI add override already exists", () => {
    expect(() =>
      applyOpenApiOverrides(
        { paths: {}, components: { schemas: { Body: { properties: { enabled: {} } } } } },
        [
          {
            op: "add",
            path: "/components/schemas/Body/properties/enabled",
            value: { type: "boolean" },
          },
        ],
      ),
    ).toThrow("cannot be added");
  });

  test("throws on duplicate operationId across the v2 webhook paths (CLI-2157 platform bug)", () => {
    const document = {
      paths: {
        "/v2/projects/{ref}/webhooks/endpoints": {
          get: { operationId: "allV2ProjectsByRefWebhooks" },
        },
        "/v2/projects/{ref}/webhooks/endpoints/{id}": {
          get: { operationId: "allV2ProjectsByRefWebhooks" },
        },
      },
    };

    expect(() => Effect.runSync(assertMergedOpenApiDocument(document))).toThrow(
      'Duplicate OpenAPI operationId "allV2ProjectsByRefWebhooks" claimed by: GET /v2/projects/{ref}/webhooks/endpoints, GET /v2/projects/{ref}/webhooks/endpoints/{id}.',
    );
  });

  test("throws when an operationId's version prefix disagrees with its path", () => {
    const document = { paths: { "/v2/x": { get: { operationId: "v1-x" } } } };

    expect(() => Effect.runSync(assertMergedOpenApiDocument(document))).toThrow(
      'OpenAPI operationId "v1-x" for GET /v2/x has version prefix "v1" that does not match the path\'s leading segment "v2".',
    );
  });

  test("warns instead of throwing when an operation has no operationId", () => {
    const document = { paths: { "/v1/a": { get: {} } } };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(() => Effect.runSync(assertMergedOpenApiDocument(document))).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(
      "OpenAPI operation GET /v1/a has no operationId; generate.ts will skip it.",
    );

    warnSpy.mockRestore();
  });

  test("applyOpenApiOverrides removes existing JSON pointers", () => {
    const withExistingPath = { paths: { "/v1/foo": { get: {} } } };
    applyOpenApiOverrides(withExistingPath, [{ op: "remove", path: "/paths/~1v1~1foo" }]);
    expect(withExistingPath.paths).toEqual({});

    const withArray = { paths: {}, components: { schemas: { Foo: { enum: ["a", "b", "c"] } } } };
    applyOpenApiOverrides(withArray, [{ op: "remove", path: "/components/schemas/Foo/enum/1" }]);
    expect(withArray.components.schemas.Foo.enum).toEqual(["a", "c"]);
  });

  test("fails when a remove override targets a missing pointer", () => {
    expect(() =>
      applyOpenApiOverrides({ paths: {} }, [{ op: "remove", path: "/paths/~1v1~1missing" }]),
    ).toThrow('JSON pointer "/paths/~1v1~1missing" does not exist.');
    expect(() =>
      applyOpenApiOverrides({ paths: {} }, [{ op: "remove", path: "/paths/~1nope/get" }]),
    ).toThrow('JSON pointer "/paths/~1nope" does not exist.');
  });

  test("fails when a replace override already matches upstream", () => {
    expect(() =>
      applyOpenApiOverrides(
        { paths: {}, components: { schemas: { Body: { required: ["a", "b"] } } } },
        [
          { op: "test", path: "/components/schemas/Body/required", value: ["a", "b"] },
          { op: "replace", path: "/components/schemas/Body/required", value: ["a", "b"] },
        ],
      ),
    ).toThrow("is redundant");
  });

  test("rejects a remove override that carries a value", () => {
    expect(() =>
      applyOpenApiOverrides({ paths: {} }, [{ op: "remove", path: "/paths", value: {} }]),
    ).toThrow("OpenAPI remove overrides must not include a value.");
  });

  describe("override file structure", () => {
    const test_ = (path: string, value: unknown = []) => ({ op: "test", path, value });
    const replace = (path: string, value: unknown = ["x"]) => ({ op: "replace", path, value });

    test("rejects a replace that is not directly preceded by a test on the same path", () => {
      expect(() =>
        parseOpenApiOverrides([{ ...replace("/a"), $comment: "Upstream is wrong." }]),
      ).toThrow("must be directly preceded by a test on the same path");
      expect(() =>
        parseOpenApiOverrides([
          { ...test_("/a"), $comment: "Upstream is wrong." },
          { op: "remove", path: "/c", $comment: "Upstream is wrong." },
          replace("/a"),
        ]),
      ).toThrow("must be directly preceded by a test on the same path");
      expect(() =>
        parseOpenApiOverrides([{ ...test_("/a"), $comment: "Upstream is wrong." }, replace("/b")]),
      ).toThrow("must be directly preceded by a test on the same path");
    });

    test("requires a $comment on every pair and standalone entry", () => {
      expect(() => parseOpenApiOverrides([test_("/a"), replace("/a")])).toThrow(
        "test at /a needs a $comment",
      );
      expect(() => parseOpenApiOverrides([{ op: "remove", path: "/a" }])).toThrow(
        "remove at /a needs a $comment",
      );
      expect(() =>
        parseOpenApiOverrides([{ op: "add", path: "/a", value: 1, $comment: " " }]),
      ).toThrow("add at /a needs a $comment");
    });

    test("accepts a commented test and replace pair on either entry", () => {
      expect(
        parseOpenApiOverrides([
          test_("/a"),
          { ...replace("/a"), $comment: "Upstream is wrong." },
          { ...test_("/b"), $comment: "Upstream is wrong." },
          replace("/b"),
        ]),
      ).toHaveLength(4);
    });

    test("rejects a file that is not a JSON Patch array", () => {
      expect(() => parseOpenApiOverrides({})).toThrow("must contain a JSON Patch array");
    });
  });
});
