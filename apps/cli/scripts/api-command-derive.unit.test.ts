import { describe, expect, it } from "@effect/vitest";
import type { ApiNoun } from "../src/commands/api/api-command-policy.ts";
import { deriveApiCommands } from "./api-command-derive.ts";

const jsonResponse = (schema: unknown) => ({
  "200": { description: "ok", content: { "application/json": { schema } } },
});

const operation = (overrides: Record<string, unknown>) => ({
  summary: "Do the thing",
  "x-scalar-stability": "experimental",
  parameters: [{ name: "ref", in: "path", required: true, schema: { type: "string" } }],
  responses: jsonResponse({ type: "object", properties: { ok: { type: "boolean" } } }),
  ...overrides,
});

const envelope = (attributes: Record<string, unknown>) => ({
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["thing"] },
              attributes: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" }, ...attributes },
              },
            },
          },
        },
      },
    },
  },
});

const unionEnvelope = (branches: ReadonlyArray<Record<string, unknown>>) => ({
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["thing"] },
              attributes: { anyOf: branches },
            },
          },
        },
      },
    },
  },
});

const closedBranch = (properties: Record<string, unknown>, required: ReadonlyArray<string>) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
});

const thingNoun: ApiNoun = {
  description: "Manage things",
  experimental: "warehouse",
  groups: { sub: "Manage sub things", "sub.deep": "Manage deep things", status: "Status" },
};

/** The spec path of an operation: the project ref, then one segment per other path parameter. */
const pathOf = (id: string, node: unknown): string => {
  const parameters: unknown = Reflect.get(Object(node), "parameters");
  const extra = Array.isArray(parameters)
    ? parameters
        .filter((parameter) => parameter.in === "path" && parameter.name !== "ref")
        .map((parameter) => `/{${parameter.name}}`)
    : [];
  return `/v1/projects/{ref}/${id}${extra.join("")}`;
};

const derive = (
  operations: Record<string, unknown>,
  generated: ReadonlyArray<string> = Object.keys(operations),
  options: {
    readonly schemas?: Record<string, unknown>;
    readonly overrides?: Partial<Parameters<typeof deriveApiCommands>[0]>;
  } = {},
) =>
  deriveApiCommands({
    spec: {
      paths: Object.fromEntries(
        Object.entries(operations).map(([id, node]) => [
          pathOf(id, node),
          { [id.startsWith("get-") ? "get" : "post"]: { operationId: id, ...(node as object) } },
        ]),
      ),
      components: {
        schemas: { Tags: { type: "array", items: { type: "string" } }, ...options.schemas },
      },
    },
    generated,
    nouns: { thing: thingNoun },
    operationIdMap: Object.fromEntries(
      Object.keys(operations).map((id) => [id, "v2EnableWarehouse" as const]),
    ),
    handWrittenRoots: new Set(),
    ...options.overrides,
  });

const named = (method: string) => ({ "x-operation": { group: "thing", method } });
const create = named("create");

describe("deriveApiCommands", () => {
  it("applies CLI-only mutation policies and rejects an unused policy", () => {
    const operations = {
      "create-thing": operation({ ...create, description: "Rebuilds the thing." }),
    };
    const result = derive(operations, undefined, {
      overrides: { policies: { "create-thing": { confirmDescription: true } } },
    });
    expect(result.problems).toEqual([]);
    expect(result.entries[0]).toMatchObject({ confirmDescription: true });
    expect(
      derive(operations, undefined, {
        overrides: { policies: { "missing-thing": { confirmDescription: true } } },
      }).problems,
    ).toEqual([expect.stringContaining("missing-thing")]);
  });

  it.each([
    { id: "get-thing", node: operation({ ...named("get"), description: "Reads the thing." }) },
    { id: "create-thing", node: operation({ ...create }) },
  ])("rejects confirmation descriptions on $id without a described mutation", ({ id, node }) => {
    const result = derive({ [id]: node }, undefined, {
      overrides: { policies: { [id]: { confirmDescription: true } } },
    });
    expect(result.problems).toEqual([expect.stringContaining("confirmation")]);
  });

  it("binds envelope body fields by JSON pointer and the project ref to the target", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({ tags: { type: "array", items: { type: "string" } } }),
      }),
    });

    expect(result.problems).toEqual([]);
    const [entry] = result.entries;
    expect(entry?.body).toEqual({ contentType: "application/json", type: "thing" });
    expect([...result.successStatuses]).toEqual([["create-thing", 200]]);
    expect(entry?.flags.map((flag) => [flag.name, flag.required, flag.repeatable])).toEqual([
      ["name", true, false],
      ["tag", false, true],
    ]);
    expect(entry?.bindings).toEqual([
      { location: "path", name: "ref", source: "target" },
      {
        location: "body",
        name: "name",
        pointer: "/data/attributes/name",
        source: "flag",
        flag: "name",
      },
      {
        location: "body",
        name: "tags",
        pointer: "/data/attributes/tags",
        source: "flag",
        flag: "tag",
      },
    ]);
  });

  it("derives envelope fields from an anyOf of closed objects and requires only what every branch requires", () => {
    const properties = { name: { type: "string" }, a: { type: "string" }, b: { type: "string" } };
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: unionEnvelope([
          closedBranch(properties, ["name", "a"]),
          closedBranch(properties, ["name", "b"]),
        ]),
      }),
    });

    expect(result.problems).toEqual([]);
    const [entry] = result.entries;
    expect(entry?.body).toEqual({ contentType: "application/json", type: "thing" });
    expect(entry?.flags.map((flag) => [flag.name, flag.required])).toEqual([
      ["name", true],
      ["a", false],
      ["b", false],
    ]);
    expect(entry?.bindings).toContainEqual({
      location: "body",
      name: "a",
      pointer: "/data/attributes/a",
      source: "flag",
      flag: "a",
    });
  });

  it("rejects envelope attributes whose anyOf branches differ in properties", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: unionEnvelope([
          closedBranch({ a: { type: "string" } }, ["a"]),
          closedBranch({ c: { type: "string" } }, ["c"]),
        ]),
      }),
    });

    expect(result.problems.join("\n")).toContain(
      "unsupported in this runtime: envelope attributes use a schema composition",
    );
  });

  it("rejects an envelope whose data declares fields beyond type and attributes", () => {
    const body = envelope({});
    const data = body.content["application/json"].schema.properties.data;
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  data: {
                    ...data,
                    properties: { ...data.properties, id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      }),
    });

    expect(result.entries).toEqual([]);
    expect(result.problems.join("\n")).toContain('envelope data declares "id"');
  });

  it("rejects an optional request body, since the runtime always sends one", () => {
    const result = derive({
      "create-thing": operation({ ...create, requestBody: { ...envelope({}), required: false } }),
    });

    expect(result.entries).toEqual([]);
    expect(result.problems).toEqual([
      "create-thing: unsupported in this runtime: request body is optional, but the runtime always sends one",
    ]);
  });

  it("rejects a JSON body that is not a data envelope", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", properties: { display_name: { type: "string" } } },
            },
          },
        },
      }),
    });

    expect(result.entries).toEqual([]);
    expect(result.problems).toEqual([
      "create-thing: unsupported in this runtime: request body is not a data envelope",
    ]);
  });

  it("turns a string enum query parameter into flag choices", () => {
    const result = derive({
      "list-things": operation({
        ...named("list"),
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          { name: "sort", in: "query", schema: { type: "string", enum: ["asc", "desc"] } },
        ],
      }),
    });

    expect(result.problems).toEqual([]);
    expect(result.entries[0]?.flags[0]).toMatchObject({ name: "sort", choices: ["asc", "desc"] });
  });

  it("derives a plain token-named query parameter as a flag", () => {
    const result = derive({
      "list-things": operation({
        ...named("list"),
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          { name: "page_token", in: "query", schema: { type: "string" } },
        ],
      }),
    });

    expect(result.problems).toEqual([]);
    expect(result.entries[0]?.flags[0]).toMatchObject({ name: "page-token" });
  });

  it.each([
    ["a binary", { "200": { description: "file", content: { "application/octet-stream": {} } } }],
    ["a text", { "200": { description: "text", content: { "text/plain": {} } } }],
    ["an empty", { "204": { description: "none" } }],
  ])("rejects %s success response", (_label, responses) => {
    const result = derive({ "create-thing": operation({ ...create, responses }) });

    expect(result.entries).toEqual([]);
    expect(result.problems.join("\n")).toContain("response is not JSON");
  });

  it.each([
    ["a numeric body field", { requestBody: envelope({ size: { type: "integer" } }) }, "size"],
    [
      "an array of numbers in a body field",
      { requestBody: envelope({ sizes: { type: "array", items: { type: "number" } } }) },
      "sizes",
    ],
  ])("rejects %s", (_label, node, field) => {
    const result = derive({ "create-thing": operation({ ...create, ...node }) });

    expect(result.entries).toEqual([]);
    expect(result.problems).toEqual([
      `create-thing: unsupported in this runtime: numeric body field "${field}"`,
    ]);
  });

  it("rejects a numeric query parameter", () => {
    const result = derive({
      "get-thing": operation({
        ...named("get"),
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
        ],
      }),
    });

    expect(result.entries).toEqual([]);
    expect(result.problems).toEqual([
      'get-thing: unsupported in this runtime: query parameter "limit" is not a scalar',
    ]);
  });

  describe("nested body fields", () => {
    const writeOnlyString = { type: "string", writeOnly: true };
    const nestedBody = (nested: Record<string, unknown>) =>
      derive({
        "create-thing": operation({ ...create, requestBody: envelope({ nested }) }),
      });

    it("binds an object and an array of objects to JSON flags named after the field", () => {
      const result = derive({
        "create-thing": operation({
          ...create,
          requestBody: envelope({
            name: { type: "string" },
            nested: { type: "object", properties: { size: { type: "string" } } },
            rules: { type: "array", items: { type: "object", properties: {} } },
          }),
        }),
      });

      expect(result.problems).toEqual([]);
      const [entry] = result.entries;
      expect(entry?.flags).toMatchObject([
        { name: "name", type: "string" },
        { name: "nested", type: "json", repeatable: false },
        { name: "rules", type: "json", repeatable: false },
      ]);
      expect(entry?.bindings.filter((binding) => binding.location === "body")).toMatchObject([
        { pointer: "/data/attributes/name", flag: "name" },
        { pointer: "/data/attributes/nested", flag: "nested" },
        { pointer: "/data/attributes/rules", flag: "rules" },
      ]);
    });

    it("rejects a sensitive nested field", () => {
      const result = nestedBody({
        type: "object",
        writeOnly: true,
        properties: { size: { type: "string" } },
      });

      expect(result.entries).toEqual([]);
      expect(result.problems.join("\n")).toContain(
        'unsupported in this runtime: body field "nested" is a secret',
      );
    });

    it("rejects an unmarked credential-like nested field", () => {
      const result = derive({
        "create-thing": operation({
          ...create,
          requestBody: envelope({ api_key: { type: "object", properties: {} } }),
        }),
      });

      expect(result.problems.join("\n")).toContain('"api_key" looks like a credential');
    });

    it.each([
      [
        "a writeOnly property",
        { type: "object", properties: { size: { type: "string" }, pin: writeOnlyString } },
        "nested.pin",
      ],
      [
        "a credential-like property name",
        { type: "object", properties: { db_password: { type: "string" } } },
        "nested.db_password",
      ],
      [
        "a secret inside array items",
        { type: "array", items: { type: "object", properties: { pin: writeOnlyString } } },
        "nested[].pin",
      ],
      [
        "a secret two levels down",
        {
          type: "object",
          properties: { inner: { type: "object", properties: { pin: writeOnlyString } } },
        },
        "nested.inner.pin",
      ],
      [
        "a secret in an anyOf member",
        { anyOf: [{ type: "object", properties: { pin: writeOnlyString } }, { type: "null" }] },
        "nested.pin",
      ],
    ])("rejects a nested field that holds %s", (_label, nested, secretPath) => {
      const result = nestedBody(nested);

      expect(result.entries).toEqual([]);
      expect(result.problems).toEqual([
        `create-thing: unsupported in this runtime: body field "nested" holds the secret "${secretPath}", and the dry-run preview masks only scalar flag values`,
      ]);
    });

    it("rejects a nested field whose patternProperties value is a secret", () => {
      const result = nestedBody({
        type: "object",
        patternProperties: { ".*": { type: "string", format: "password" } },
      });

      expect(result.entries).toEqual([]);
      expect(result.problems).toEqual([
        'create-thing: unsupported in this runtime: body field "nested" is a secret, and the dry-run preview masks only scalar flag values',
      ]);
    });

    it("accepts a nested field whose schema refers back to itself when it holds no secret", () => {
      const node = {
        type: "object",
        properties: { label: { type: "string" }, child: { $ref: "#/components/schemas/Node" } },
      };
      const result = derive(
        {
          "create-thing": operation({
            ...create,
            requestBody: envelope({ tree: { $ref: "#/components/schemas/Node" } }),
          }),
        },
        ["create-thing"],
        { schemas: { Node: node } },
      );

      expect(result.problems).toEqual([]);
    });
  });

  it("rejects a body field that collides with a reserved runtime flag", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({ wait: { type: "boolean" } }),
      }),
    });

    expect(result.problems.join("\n")).toContain('"--wait"');
  });

  it.each([
    ["a query parameter", { name: "data", in: "query", schema: { type: "string" } }],
    ["a path parameter", { name: "data", in: "path", required: true, schema: { type: "string" } }],
  ])("rejects %s named like the top-level body key", (_label, parameter) => {
    const result = derive({
      "create-thing": operation({
        ...create,
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          parameter,
        ],
        requestBody: envelope({}),
      }),
    });

    expect(result.problems.join("\n")).toContain(
      'create-thing: parameter "data" collides with the top-level body key "data"',
    );
  });

  it("rejects a body field named like a registered global flag", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({ profile: { type: "string" } }),
      }),
    });

    expect(result.problems.join("\n")).toContain('"--profile"');
  });

  it("names a command from the operation's x-operation", () => {
    const result = derive({ "create-thing": operation(create) });

    expect(result.problems).toEqual([]);
    expect(result.entries.map((entry) => entry.command)).toEqual([["thing", "create"]]);
  });

  describe("x-search-hints", () => {
    it("emits the hints the operation carries on its entry", () => {
      const hints = { intents: ["do the thing", "make a thing"], keywords: ["create"] };
      const result = derive({ "create-thing": operation({ ...create, "x-search-hints": hints }) });

      expect(result.problems).toEqual([]);
      expect(result.entries[0]?.searchHints).toEqual(hints);
    });

    it("leaves keywords out when the operation has none, and emits no hints without the block", () => {
      const withIntents = derive({
        "create-thing": operation({ ...create, "x-search-hints": { intents: ["make a thing"] } }),
      });
      const without = derive({ "create-thing": operation(create) });

      expect(withIntents.entries[0]?.searchHints).toEqual({ intents: ["make a thing"] });
      expect(without.problems).toEqual([]);
      expect(without.entries[0]).not.toHaveProperty("searchHints");
    });

    it.each([
      ["an unknown key", { intents: ["make a thing"], bogus: 1 }],
      ["no intents", { keywords: ["create"] }],
      ["an empty intent list", { intents: [] }],
      ["an empty intent", { intents: [""] }],
      ["an intent of only spaces", { intents: ["make a thing", "   "] }],
      ["a keyword of only spaces", { intents: ["make a thing"], keywords: [" \t"] }],
      ["a keyword that is not a string", { intents: ["make a thing"], keywords: [1] }],
      ["a value that is not an object", "make a thing"],
    ])("reports %s as a problem naming the operation", (_label, hints) => {
      const result = derive({ "create-thing": operation({ ...create, "x-search-hints": hints }) });

      expect(result.problems).toEqual([
        expect.stringContaining("create-thing: invalid x-search-hints"),
      ]);
      expect(result.entries).toEqual([]);
    });
  });

  describe("x-search-hints on flags", () => {
    const ref = { name: "ref", in: "path", required: true, schema: { type: "string" } };
    const hints = { intents: ["narrow the result"], keywords: ["filter"] };
    const queryOperation = (hintsBlock: unknown) =>
      operation({
        ...create,
        parameters: [
          ref,
          {
            name: "page_size",
            in: "query",
            schema: { type: "string" },
            "x-search-hints": hintsBlock,
          },
          { name: "other", in: "query", schema: { type: "string" } },
        ],
      });
    const bodyOperation = (hintsBlock: unknown) =>
      operation({
        ...create,
        requestBody: envelope({
          title: { type: "string", "x-search-hints": hintsBlock },
          plain: { type: "string" },
        }),
      });

    it.each([
      ["a query parameter", queryOperation(hints), "page-size"],
      ["a body property", bodyOperation(hints), "title"],
    ])("gives the flag of %s the hints it carries", (_label, node, flagName) => {
      const result = derive({ "create-thing": node });
      const flags = result.entries[0]?.flags ?? [];

      expect(result.problems).toEqual([]);
      expect(flags.find((flag) => flag.name === flagName)?.searchHints).toEqual(hints);
      expect(flags.filter((flag) => flag.searchHints !== undefined)).toHaveLength(1);
    });

    it("reads the hints of a body property that is a shared schema reference", () => {
      const result = derive(
        {
          "create-thing": operation({
            ...create,
            requestBody: envelope({ title: { $ref: "#/components/schemas/Title" } }),
          }),
        },
        undefined,
        { schemas: { Title: { type: "string", "x-search-hints": hints } } },
      );

      expect(result.problems).toEqual([]);
      expect(result.entries[0]?.flags.find((flag) => flag.name === "title")?.searchHints).toEqual(
        hints,
      );
    });

    it("reads body property hints from branches that declare the same properties", () => {
      const branch = (required: ReadonlyArray<string>) =>
        closedBranch(
          { name: { type: "string" }, note: { type: "string", "x-search-hints": hints } },
          required,
        );
      const result = derive({
        "create-thing": operation({
          ...create,
          requestBody: unionEnvelope([branch(["name"]), branch(["name", "note"])]),
        }),
      });

      expect(result.problems).toEqual([]);
      expect(result.entries[0]?.flags.find((flag) => flag.name === "note")?.searchHints).toEqual(
        hints,
      );
    });

    it.each([
      [
        "a query parameter",
        queryOperation({ intents: [] }),
        'create-thing: invalid x-search-hints on query parameter "page_size"',
      ],
      [
        "a body property",
        bodyOperation({ intents: ["narrow the result"], keywords: ["  "] }),
        'create-thing: invalid x-search-hints on body field "title"',
      ],
    ])(
      "reports an invalid block on %s, naming the operation and the field",
      (_label, node, message) => {
        const result = derive({ "create-thing": node });

        expect(result.problems).toEqual([expect.stringContaining(message)]);
        expect(result.entries).toEqual([]);
      },
    );
  });

  it("strips the stage paragraph from the description whatever the stage word", () => {
    const describe = (description: string) =>
      derive({ "create-thing": operation({ ...create, description }) }).entries[0]?.description;

    expect(describe("Does the thing.\n\nThis endpoint is currently in its **Alpha** stage.")).toBe(
      "Does the thing.",
    );
    expect(describe("Does the thing.\n\nThis endpoint is currently in its **Beta** stage.\n")).toBe(
      "Does the thing.",
    );
    expect(describe("This endpoint is currently in its **Alpha** stage.")).toBeUndefined();
  });

  it("generates an operation whatever its stability", () => {
    const result = derive({
      "create-thing": operation({ ...create, "x-scalar-stability": "stable" }),
    });

    expect(result.problems).toEqual([]);
    expect(result.entries).toHaveLength(1);
  });

  it("names array body flags in the singular and keeps other fields as they are", () => {
    const list = { type: "array", items: { type: "string" } };
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({
          categories: list,
          tables: list,
          access: list,
          status: list,
          analysis: list,
          sizes: { type: "string" },
        }),
      }),
    });

    expect(result.problems).toEqual([]);
    expect(result.entries[0]?.flags.map((flag) => flag.name)).toEqual([
      "name",
      "category",
      "table",
      "access",
      "status",
      "analysis",
      "sizes",
    ]);
  });

  it("rejects a singularised flag that collides with another flag", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({
          table: { type: "string" },
          tables: { type: "array", items: { type: "string" } },
        }),
      }),
    });

    expect(result.problems.join("\n")).toContain('"--table"');
  });

  it("marks writeOnly and password-format body fields sensitive", () => {
    const result = derive({
      "create-thing": operation({
        ...create,
        requestBody: envelope({
          api_secret: { type: "string", writeOnly: true },
          pin: { type: "string", format: "password" },
          recovery_codes: { type: "array", items: { type: "string", writeOnly: true } },
        }),
      }),
    });

    expect(result.problems).toEqual([]);
    expect(result.entries[0]?.flags.map((flag) => [flag.name, flag.sensitive === true])).toEqual([
      ["name", false],
      ["api-secret", true],
      ["pin", true],
      ["recovery-code", true],
    ]);
  });

  it("accepts a credential-like field that is marked x-sensitive and rejects it otherwise", () => {
    const body = (api_key: Record<string, unknown>) => envelope({ api_key });
    const flagOf = (result: ReturnType<typeof derive>) =>
      result.entries[0]?.flags.find((flag) => flag.name === "api-key");

    const marked = derive({
      "create-thing": operation({
        ...create,
        requestBody: body({ type: "string", "x-sensitive": true }),
      }),
    });
    const unmarked = derive({
      "create-thing": operation({ ...create, requestBody: body({ type: "string" }) }),
    });

    expect(marked.problems).toEqual([]);
    expect(flagOf(marked)?.sensitive).toBe(true);
    expect(unmarked.problems.join("\n")).toContain('"api_key" looks like a credential');
  });

  describe("wait from response links", () => {
    const requiredChain = {
      type: "object",
      required: ["data"],
      properties: {
        data: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
    };
    const changeResponse = (
      links: unknown,
      schema: unknown = requiredChain,
      mediaType = "json",
    ) => ({
      "202": {
        description: "accepted",
        content: { [mediaType === "json" ? "application/json" : mediaType]: { schema } },
        links,
      },
    });
    const poll = {
      status: "/data/attributes/status",
      succeeded: ["done"],
      failed: ["broken"],
      error: "/data/attributes/reason",
    };
    const readSchema = {
      type: "object",
      required: ["data"],
      properties: {
        data: {
          type: "object",
          required: ["attributes"],
          properties: {
            attributes: {
              type: "object",
              required: ["status"],
              properties: {
                status: { type: "string", enum: ["done", "broken", "pending"] },
                reason: { type: "string" },
              },
            },
          },
        },
      },
    };
    const readOf = (xOperation: unknown, responses: unknown = jsonResponse(readSchema)) =>
      operation({
        "x-operation": xOperation,
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          { name: "thing_id", in: "query", schema: { type: "string" } },
        ],
        responses,
      });
    const readWith = (readPoll: unknown, responses?: unknown) =>
      readOf({ group: "thing", method: "get", poll: readPoll }, responses);
    const hiddenWith = (readPoll: object, responses?: unknown, inspect = "get-inspect") =>
      readOf({ poll: { ...readPoll, inspect } }, responses);
    const readThing = readWith(poll);
    const hiddenThing = hiddenWith(poll);
    const link = (parameters: Record<string, string>, operationId = "get-thing") => ({
      setup: { operationId, parameters },
    });
    const changeThing = (links: unknown, schema?: unknown) =>
      operation({ ...create, responses: changeResponse(links, schema) });
    const waitOf = (result: ReturnType<typeof derive>) =>
      result.entries.find((entry) => entry.operationId === "create-thing")?.wait;
    const inspectThing = operation(named("status"));
    /** `create-thing` and an inspect command are generated; poll-only reads stay hidden. */
    const deriveHidden = (operations: Record<string, unknown>, inspect: unknown = inspectThing) =>
      derive({ ...operations, "get-inspect": inspect }, ["create-thing", "get-inspect"]);

    it("builds the wait from the polled target and leaves the shared path parameter to the runtime", () => {
      const result = derive({
        "create-thing": changeThing(
          link({ ref: "$request.path.ref", thing_id: "$response.body#/data/id" }),
        ),
        "get-thing": readThing,
      });

      expect(result.problems).toEqual([]);
      expect(waitOf(result)).toEqual({
        read: "get-thing",
        params: { thing_id: "/data/id" },
        ...poll,
      });
    });

    it("resolves wait pointers from +json responses", () => {
      const jsonApi = (schema: unknown) => ({
        "200": { description: "ok", content: { "application/vnd.api+json": { schema } } },
      });
      const result = derive({
        "create-thing": operation({
          ...create,
          responses: changeResponse(
            link({ thing_id: "$response.body#/data/id" }),
            requiredChain,
            "application/vnd.api+json",
          ),
        }),
        "get-thing": readWith(poll, jsonApi(readSchema)),
      });

      expect(result.problems).toEqual([]);
      expect(waitOf(result)?.read).toBe("get-thing");
    });

    it("resolves escaped status and error pointers against property names", () => {
      const escapedRead = {
        type: "object",
        required: ["a/b", "c~d"],
        properties: {
          "a/b": { type: "string", enum: ["done", "broken"] },
          "c~d": { type: "string" },
        },
      };
      const result = derive({
        "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" })),
        "get-thing": readWith(
          { ...poll, status: "/a~1b", error: "/c~0d" },
          jsonResponse(escapedRead),
        ),
      });

      expect(result.problems).toEqual([]);
      expect(waitOf(result)).toMatchObject({ status: "/a~1b", error: "/c~0d" });
    });

    it("accepts a link parameter pointing at a required property with escaped characters", () => {
      const escapedChange = {
        type: "object",
        required: ["a~/b"],
        properties: { "a~/b": { type: "string" } },
      };
      const result = derive(
        {
          "create-thing": changeThing(link({ thing_id: "$response.body#/a~0~1b" }), escapedChange),
          "get-thing": readThing,
        },
        ["create-thing", "get-thing"],
      );

      expect(result.problems).toEqual([]);
    });

    it("ignores a link whose target has no poll", () => {
      const result = derive({
        "create-thing": changeThing(link({})),
        "get-thing": operation(named("get")),
      });

      expect(result.problems).toEqual([]);
      expect(waitOf(result)).toBeUndefined();
    });

    it.each([
      ["without a command name", hiddenThing],
      ["with a command name", readWith({ ...poll, inspect: "get-inspect" })],
    ])("keeps a polled read %s internal when it is not generated", (_label, read) => {
      const result = deriveHidden({
        "create-thing": changeThing(
          link({ ref: "$request.path.ref", thing_id: "$response.body#/data/id" }),
        ),
        "get-thing": read,
      });

      expect(result.problems).toEqual([]);
      expect(result.entries.map((entry) => entry.command)).toEqual([
        ["thing", "create"],
        ["thing", "status"],
      ]);
      expect(waitOf(result)).toEqual({
        read: "get-thing",
        params: { thing_id: "/data/id" },
        ...poll,
      });
      expect(result.pollTargets).toEqual([
        {
          operationId: "get-thing",
          definition: "v2EnableWarehouse",
          summary: "Do the thing",
          inspect: "get-inspect",
        },
      ]);
    });

    it("rejects a poll-only read whose success response is not JSON", () => {
      const result = deriveHidden({
        "create-thing": changeThing(
          link({ ref: "$request.path.ref", thing_id: "$response.body#/data/id" }),
        ),
        "get-thing": hiddenWith(poll, { "200": { description: "none" } }),
      });

      expect(result.pollTargets).toEqual([]);
      expect(result.problems.join("\n")).toContain("get-thing: unsupported in this runtime");
    });

    it("records a poll-only read once when several mutations link to it", () => {
      const result = derive(
        {
          "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" })),
          "update-thing": operation({
            ...named("update"),
            responses: changeResponse(link({ thing_id: "$response.body#/data/id" })),
          }),
          "get-thing": hiddenThing,
          "get-inspect": inspectThing,
        },
        ["create-thing", "update-thing", "get-inspect"],
      );

      expect(result.problems).toEqual([]);
      expect(result.entries.map((entry) => [entry.operationId, entry.wait?.read])).toEqual([
        ["create-thing", "get-thing"],
        ["get-inspect", undefined],
        ["update-thing", "get-thing"],
      ]);
      expect(result.pollTargets.map((target) => target.operationId)).toEqual(["get-thing"]);
    });

    it("ignores a poll-only read that no generated operation links to", () => {
      const result = deriveHidden({
        "create-thing": operation(create),
        "get-thing": hiddenThing,
      });

      expect(result.problems).toEqual([]);
      expect(result.pollTargets).toEqual([]);
    });

    it.each([
      ["without a command name", readOf({ poll })],
      ["with a command name", readThing],
    ])(
      "rejects a linked polled read %s that is not generated and sets no inspect",
      (_label, read) => {
        const result = deriveHidden({ "create-thing": changeThing(link({})), "get-thing": read });

        expect(result.problems).toEqual([
          'create-thing: link "setup" targets polled operation "get-thing", which is not a generated command and sets no poll.inspect',
        ]);
        expect(waitOf(result)).toBeUndefined();
        expect(result.pollTargets).toEqual([]);
      },
    );

    it.each([
      ["a misspelled poll key", { pool: { ...poll, inspect: "get-inspect" } }, "pool"],
      ["a partial command name", { group: "thing" }, "a command name needs both group and method"],
    ])("rejects a linked read whose x-operation has %s", (_label, xOperation, reason) => {
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": readOf(xOperation),
      });

      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain(
        'create-thing: link "setup" targets "get-thing", whose x-operation is invalid',
      );
      expect(result.problems[0]).toContain(reason);
      expect(waitOf(result)).toBeUndefined();
    });

    it("polls a generated read as its own command even when it sets inspect", () => {
      const result = derive(
        {
          "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" })),
          "get-thing": readWith({ ...poll, inspect: "get-inspect" }),
          "get-inspect": inspectThing,
        },
        ["create-thing", "get-thing", "get-inspect"],
      );

      expect(result.problems).toEqual([]);
      expect(waitOf(result)?.read).toBe("get-thing");
      expect(result.pollTargets).toEqual([]);
    });

    it.each([
      ["group without method", { group: "thing" }],
      ["method without group", { method: "create" }],
    ])("rejects a command name with %s", (_label, xOperation) => {
      const result = derive({ "create-thing": operation({ "x-operation": xOperation }) });

      expect(result.problems).toEqual([
        "create-thing: invalid x-operation: a command name needs both group and method",
      ]);
    });

    it("rejects a generated operation whose x-operation has no command name", () => {
      const result = derive(
        {
          "create-thing": changeThing(link({})),
          "get-thing": hiddenThing,
          "get-inspect": inspectThing,
        },
        ["create-thing", "get-thing", "get-inspect"],
      );

      expect(result.problems).toEqual([
        "get-thing: no command name; set x-operation group and method",
      ]);
    });

    it("rejects an inspect command that needs input beyond the project ref", () => {
      const result = deriveHidden(
        { "create-thing": changeThing(link({})), "get-thing": hiddenThing },
        operation({
          ...named("status"),
          parameters: [
            { name: "ref", in: "path", required: true, schema: { type: "string" } },
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
        }),
      );

      expect(result.problems).toEqual([
        'get-thing: inspect operation "get-inspect" needs input beyond the project ref',
      ]);
    });

    it("rejects an inspect command that changes state", () => {
      const result = derive(
        {
          "create-thing": changeThing(link({})),
          "get-thing": hiddenWith(poll, undefined, "reset-thing"),
          "reset-thing": operation(named("delete")),
        },
        ["create-thing", "reset-thing"],
      );

      expect(result.problems).toEqual([
        'get-thing: inspect operation "reset-thing" must be a read-only command',
      ]);
    });

    it("rejects an inspect operation that is not generated", () => {
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": hiddenWith(poll, undefined, "get-missing"),
      });

      expect(result.problems).toEqual([
        'get-thing: inspect operation "get-missing" is not a generated operation',
      ]);
    });

    it("rejects a poll-only read that declares poll and also links to a polled operation", () => {
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": operation({
          ...hiddenThing,
          responses: {
            "200": { ...jsonResponse(readSchema)["200"], links: link({}, "get-other") },
          },
        }),
        "get-other": hiddenThing,
      });

      expect(result.problems.join("\n")).toContain(
        'get-thing: declares poll and also links to the polled operation "get-other"; use one',
      );
    });

    it("ignores an invalid x-operation on an operation only a poll-only read links to", () => {
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": operation({
          ...hiddenThing,
          responses: {
            "200": { ...jsonResponse(readSchema)["200"], links: link({}, "get-other") },
          },
        }),
        "get-other": readOf({ group: "thing" }),
      });

      expect(result.problems).toEqual([]);
      expect(result.pollTargets.map((target) => target.operationId)).toEqual(["get-thing"]);
    });

    it.each([
      ["a mutation", "update-thing", hiddenThing, "must use GET"],
      [
        "a request body",
        "get-thing",
        { ...hiddenThing, requestBody: envelope({}) },
        "must not require a request body",
      ],
      [
        "no project scope",
        "get-thing",
        { ...hiddenThing, parameters: [] },
        "must be scoped by a project ref path parameter",
      ],
      [
        "invalid poll metadata",
        "get-thing",
        hiddenWith({ ...poll, succeeded: "done" }),
        "whose x-operation is invalid",
      ],
    ] as const)("rejects a poll-only read with %s", (_label, id, read, message) => {
      const result = deriveHidden({ "create-thing": changeThing(link({}, id)), [id]: read });

      expect(result.problems.join("\n")).toContain(message);
    });

    it("rejects a poll-only read missing from the typed client", () => {
      const result = derive(
        {
          "create-thing": changeThing(link({})),
          "get-thing": hiddenThing,
          "get-inspect": inspectThing,
        },
        ["create-thing", "get-inspect"],
        {
          overrides: {
            operationIdMap: {
              "create-thing": "v2EnableWarehouse",
              "get-inspect": "v2EnableWarehouse",
            },
          },
        },
      );

      expect(result.problems).toEqual([
        "get-thing: polling target is missing from the typed client; regenerate @supabase/api",
      ]);
    });

    it("derives a self wait on a read that declares its own poll", () => {
      const result = derive({ "get-thing": readThing });

      expect(result.problems).toEqual([]);
      expect(result.entries[0]?.wait).toEqual({ read: "get-thing", params: {}, ...poll });
    });

    it("rejects a read that declares poll and also links to a polled operation", () => {
      const result = derive({
        "get-thing": readThing,
        "get-other": operation({
          ...readThing,
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: requiredChain } },
              links: link({ thing_id: "$response.body#/data/id" }),
            },
          },
        }),
      });

      expect(result.problems.join("\n")).toContain(
        'declares poll and also links to the polled operation "get-thing"; use one',
      );
    });

    it("rejects a poll status pointer that does not resolve in the read response", () => {
      const result = derive({
        "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" })),
        "get-thing": readWith({ ...poll, status: "/data/attributes/missing" }),
      });

      expect(result.problems.join("\n")).toContain(
        'wait.status pointer "/data/attributes/missing"',
      );
    });

    it.each([
      [
        "an error pointer the read response does not have",
        hiddenWith({ ...poll, error: "/data/attributes/nope" }),
        'wait.error pointer "/data/attributes/nope" does not resolve in the get-thing response',
      ],
      [
        "an empty succeeded list",
        hiddenWith({ ...poll, succeeded: [] }),
        "wait.succeeded must list at least one status",
      ],
      [
        "a status outside the status enum",
        hiddenWith({ ...poll, failed: ["bogus"] }),
        'wait status "bogus" is not in the status enum of get-thing',
      ],
      [
        "a status that both succeeds and fails",
        hiddenWith({ ...poll, failed: [...poll.succeeded] }),
        'wait status "done" is listed as both succeeded and failed',
      ],
      [
        "a required read parameter the link does not supply",
        operation({
          ...hiddenThing,
          parameters: [
            { name: "ref", in: "path", required: true, schema: { type: "string" } },
            { name: "thing_id", in: "query", required: true, schema: { type: "string" } },
          ],
        }),
        'wait.params does not supply required parameter "thing_id" of get-thing',
      ],
    ])("rejects a poll with %s", (_label, read, message) => {
      const result = deriveHidden({ "create-thing": changeThing(link({})), "get-thing": read });

      expect(result.problems.map((problem) => problem.replace(/^[^:]+: /u, ""))).toContain(message);
    });

    it.each([
      [
        "an unsupported expression",
        link({ thing_id: "$request.query.id" }),
        "unsupported expression",
      ],
      ["an unknown target", link({}, "get-missing"), 'unknown operation "get-missing"'],
      [
        "a request path expression other than ref",
        link({ ref: "$request.path.other" }),
        'link "setup" parameter "ref": only "$request.path.ref" is supported in this runtime',
      ],
      [
        "a link without a target operationId",
        { setup: { parameters: {} } },
        'link "setup" must name its target with operationId',
      ],
      [
        "a ref expression bound to a parameter of another name",
        link({ other: "$request.path.ref" }),
        'link "setup" parameter "other": "$request.path.ref" needs a path parameter of that name on both operations',
      ],
      [
        "a parameter the polled read does not take",
        link({ bogus: "$response.body#/data/id" }),
        'wait.params "bogus" is not a query or path parameter of get-thing',
      ],
      [
        "a pointer the change response does not have",
        link({ thing_id: "$response.body#/data/missing" }),
        'wait.params "thing_id" pointer "/data/missing" does not resolve in the response',
      ],
      [
        "two links to a polled operation",
        { first: link({}).setup, second: link({}).setup },
        "more than one response link targets a polled operation (get-thing, get-thing)",
      ],
    ])("rejects %s", (_label, links, message) => {
      const result = derive({ "create-thing": changeThing(links), "get-thing": readThing });

      expect(result.problems.join("\n")).toContain(message);
    });

    it.each([
      [
        "a status that is not required",
        {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["attributes"],
              properties: {
                attributes: { type: "object", properties: { status: { type: "string" } } },
              },
            },
          },
        },
      ],
      [
        "a nullable status",
        {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["attributes"],
              properties: {
                attributes: {
                  type: "object",
                  required: ["status"],
                  properties: { status: { type: "string", nullable: true } },
                },
              },
            },
          },
        },
      ],
      [
        "an enclosing object that is not required",
        {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              properties: {
                attributes: {
                  type: "object",
                  required: ["status"],
                  properties: { status: { type: "string" } },
                },
              },
            },
          },
        },
      ],
      [
        "a nullable response",
        {
          type: "object",
          nullable: true,
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["attributes"],
              properties: {
                attributes: {
                  type: "object",
                  required: ["status"],
                  properties: { status: { type: "string" } },
                },
              },
            },
          },
        },
      ],
    ])("rejects a poll status read from %s", (_label, schema) => {
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": hiddenWith(poll, jsonResponse(schema)),
      });

      expect(result.problems.join("\n")).toContain(
        'wait.status pointer "/data/attributes/status" is not required at every level of the get-thing response',
      );
    });

    it("rejects a poll status that is not a string in the read response", () => {
      const numericStatus = {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              attributes: { type: "object", properties: { status: { type: "integer" } } },
            },
          },
        },
      };
      const result = deriveHidden({
        "create-thing": changeThing(link({})),
        "get-thing": hiddenWith(poll, jsonResponse(numericStatus)),
      });

      expect(result.problems.join("\n")).toContain(
        'wait.status pointer "/data/attributes/status" is not a string in the get-thing response',
      );
    });

    it("rejects a wait parameter whose linked value has another type than the read parameter", () => {
      const numericId = {
        type: "object",
        required: ["data"],
        properties: {
          data: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
        },
      };
      const result = derive({
        "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" }), numericId),
        "get-thing": readThing,
      });

      expect(result.problems.join("\n")).toContain(
        'wait.params "thing_id" pointer "/data/id" is integer but get-thing parameter "thing_id" is string',
      );
    });

    it("rejects path-item parameters on a poll-only read", () => {
      const result = deriveApiCommands({
        spec: {
          paths: {
            "/v1/projects/{ref}/create-thing": {
              post: {
                operationId: "create-thing",
                ...changeThing(link({})),
              },
            },
            "/v1/projects/{ref}/get-inspect": {
              post: { operationId: "get-inspect", ...inspectThing },
            },
            "/v1/projects/{ref}/get-thing": {
              parameters: [{ name: "extra", in: "query", schema: { type: "string" } }],
              get: { operationId: "get-thing", ...hiddenThing },
            },
          },
        },
        generated: ["create-thing", "get-inspect"],
        nouns: { thing: thingNoun },
        operationIdMap: {
          "create-thing": "v2EnableWarehouse",
          "get-inspect": "v2EnableWarehouse",
          "get-thing": "v2EnableWarehouse",
        },
        handWrittenRoots: new Set(),
      });

      expect(result.problems).toContain(
        "get-thing: unsupported in this runtime: path-item parameters on /v1/projects/{ref}/get-thing; declare them on the operation",
      );
    });

    it("rejects a linked wait on an operation with several 2xx responses", () => {
      const responses = {
        ...changeResponse(link({ thing_id: "$response.body#/data/id" })),
        "200": { description: "done", content: { "application/json": { schema: requiredChain } } },
      };
      const result = derive({
        "create-thing": operation({ ...create, responses }),
        "get-thing": readThing,
      });

      expect(result.problems.join("\n")).toContain("a wait needs a single 2xx response");
    });

    it("rejects a poll-only read with several 2xx responses", () => {
      const responses = {
        ...jsonResponse(readSchema),
        "201": { description: "created", content: { "application/json": { schema: readSchema } } },
      };
      const result = deriveHidden({
        "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" })),
        "get-thing": hiddenWith(poll, responses),
      });

      expect(result.problems.join("\n")).toContain('wait.read "get-thing" has several 2xx');
    });

    it.each([
      [
        "a property that is not required in the enclosing object",
        {
          type: "object",
          required: ["data"],
          properties: { data: { type: "object", properties: { id: { type: "string" } } } },
        },
      ],
      [
        "an enclosing object that is not required",
        {
          type: "object",
          properties: {
            data: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
          },
        },
      ],
      [
        "a required property that is nullable",
        {
          type: "object",
          required: ["data"],
          properties: {
            data: {
              type: "object",
              required: ["id"],
              properties: { id: { type: "string", nullable: true } },
            },
          },
        },
      ],
    ])("rejects a wait value taken from %s", (_label, schema) => {
      const result = derive({
        "create-thing": changeThing(link({ thing_id: "$response.body#/data/id" }), schema),
        "get-thing": readThing,
      });

      expect(waitOf(result)).toBeUndefined();
      expect(result.problems.join("\n")).toContain("is not required at every level");
    });
  });

  describe("nested groups", () => {
    it("derives a command path from a dotted group, three levels deep", () => {
      const result = derive({
        "create-thing": operation({ "x-operation": { group: "thing.sub", method: "create" } }),
        "create-deep": operation({ "x-operation": { group: "thing.sub.deep", method: "create" } }),
      });

      expect(result.problems).toEqual([]);
      expect(result.entries.map((entry) => entry.command)).toEqual([
        ["thing", "sub", "create"],
        ["thing", "sub", "deep", "create"],
      ]);
    });
  });

  describe("path parameters", () => {
    const withParameters = (...parameters: ReadonlyArray<unknown>) =>
      operation({
        "x-operation": { group: "thing", method: "get" },
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          ...parameters,
        ],
      });
    const pathParameter = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
      ...extra,
    });

    it("binds the one other path parameter to a positional argument named after it", () => {
      const result = derive({
        "get-thing": withParameters(
          pathParameter("function_slug", { description: "Slug of the function." }),
        ),
      });

      expect(result.problems).toEqual([]);
      const [entry] = result.entries;
      expect(entry?.argument).toEqual({
        name: "function-slug",
        description: "Slug of the function.",
      });
      expect(entry?.bindings).toEqual([
        { location: "path", name: "ref", source: "target" },
        { location: "path", name: "function_slug", source: "argument", argument: "function-slug" },
      ]);
      expect(entry?.flags).toEqual([]);
    });

    it.each([
      [
        "a second path parameter",
        withParameters(pathParameter("version"), pathParameter("id")),
        'unsupported in this runtime: more than one path parameter besides "ref"',
      ],
      [
        "a path parameter that is not a scalar",
        withParameters(
          pathParameter("version", { schema: { type: "array", items: { type: "string" } } }),
        ),
        'path parameter "version" is not a scalar',
      ],
      [
        "a path parameter that is not a string",
        withParameters(pathParameter("version", { schema: { type: "boolean" } })),
        'unsupported in this runtime: path parameter "version" is not a string',
      ],
      [
        "a path parameter named like a query parameter",
        withParameters(pathParameter("version"), {
          name: "version",
          in: "query",
          schema: { type: "string" },
        }),
        '"version" is used by more than one of',
      ],
      [
        "a path parameter that stands in for no ref",
        operation({
          "x-operation": { group: "thing", method: "get" },
          parameters: [pathParameter("version")],
        }),
        'operation has no "ref" path parameter',
      ],
    ])("rejects %s", (_label, node, message) => {
      const result = derive({ "get-thing": node });

      expect(result.problems.join("\n")).toContain(message);
    });
  });

  describe("header parameters", () => {
    const withHeaders = (...headers: ReadonlyArray<unknown>) =>
      operation({
        ...create,
        parameters: [
          { name: "ref", in: "path", required: true, schema: { type: "string" } },
          ...headers,
        ],
      });
    const header = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      in: "header",
      schema: { type: "string" },
      ...extra,
    });

    it.each([
      ["a header parameter", header("Idempotency-Key")],
      ["a required header parameter", header("X-Trace-Id", { required: true })],
      ["a credential-named header", header("X-Api-Key")],
    ])("rejects %s", (_label, parameter) => {
      const result = derive({ "create-thing": withHeaders(parameter) });

      expect(result.entries).toEqual([]);
      expect(result.problems).toEqual([
        `create-thing: unsupported in this runtime: header parameter "${parameter.name}"`,
      ]);
    });

    it("gives no flag to Authorization, Content-Type or Accept in any case", () => {
      const result = derive({
        "create-thing": withHeaders(
          header("Authorization"),
          header("content-type"),
          header("ACCEPT"),
        ),
      });

      expect(result.problems).toEqual([]);
      expect(result.entries[0]?.flags).toEqual([]);
    });

    it("rejects a cookie parameter", () => {
      const result = derive({
        "create-thing": operation({
          ...create,
          requestBody: envelope({}),
          parameters: [
            { name: "ref", in: "path", required: true, schema: { type: "string" } },
            { name: "session", in: "cookie", schema: { type: "string" } },
          ],
        }),
      });

      expect(result.problems.join("\n")).toContain(
        'unsupported in this runtime: cookie parameter "session"',
      );
    });
  });

  it.each([
    [
      "a sub-group without a description",
      { "create-thing": operation({ "x-operation": { group: "thing.other", method: "create" } }) },
      'group "other" has no description in the nouns table',
    ],
    [
      "a leaf command that is also a group",
      {
        "get-status": operation({ "x-operation": { group: "thing", method: "status" } }),
        "get-detail": operation({ "x-operation": { group: "thing.status", method: "get" } }),
      },
      'command "thing status" is both a command and a group',
    ],
    [
      "an operation without a ref path parameter",
      { "create-thing": operation({ ...create, parameters: [] }) },
      'operation has no "ref" path parameter',
    ],
    [
      "an unknown key in x-operation",
      {
        "create-thing": operation({
          "x-operation": { group: "thing", method: "create", bogus: 1 },
        }),
      },
      "create-thing: invalid x-operation",
    ],
    [
      "a generated operation that has no x-operation",
      { "create-thing": operation({}) },
      "create-thing: no command name",
    ],
  ])("rejects %s", (_label, operations, message) => {
    const result = derive(operations);

    expect(result.problems.join("\n")).toContain(message);
  });

  describe("operation rejections", () => {
    const ref = { name: "ref", in: "path", required: true, schema: { type: "string" } };
    const withParameters = (...parameters: ReadonlyArray<unknown>) =>
      operation({ ...create, parameters: [ref, ...parameters] });

    it.each([
      [
        "a response status that is not a number",
        { "create-thing": operation({ ...create, responses: { "2XX": { description: "ok" } } }) },
        'create-thing: unsupported in this runtime: response status "2XX"',
      ],
      [
        "an operation with no 2xx response",
        {
          "create-thing": operation({ ...create, responses: { "400": { description: "bad" } } }),
        },
        "create-thing: operation has no 2xx response",
      ],
      [
        "a noun missing from the nouns table",
        { "create-thing": operation({ "x-operation": { group: "other", method: "create" } }) },
        'create-thing: noun "other" is missing from the nouns table',
      ],
      [
        "a command that is not lowercase kebab-case",
        { "create-thing": operation({ "x-operation": { group: "thing", method: "Create" } }) },
        'create-thing: command "thing Create" must be lowercase kebab-case words',
      ],
      [
        "a command generated twice",
        { "create-thing": operation(create), "create-other": operation(create) },
        'create-other: command "thing create" is already generated by create-thing',
      ],
      [
        "a command declared after the group that contains it",
        {
          "get-detail": operation({ "x-operation": { group: "thing.status", method: "get" } }),
          "get-status": operation({ "x-operation": { group: "thing", method: "status" } }),
        },
        'get-status: command "thing status" is both a command and a group',
      ],
      [
        "a poll on an operation that is not a read",
        {
          "create-thing": operation({
            "x-operation": {
              group: "thing",
              method: "create",
              poll: { status: "/ok", succeeded: ["done"], failed: [] },
            },
          }),
        },
        "create-thing: poll belongs on a read operation, not POST",
      ],
      [
        "an operation with no summary",
        { "create-thing": operation({ ...create, summary: undefined }) },
        "create-thing: operation has no summary",
      ],
      [
        "a server-side dry_run query parameter",
        {
          "create-thing": withParameters({
            name: "dry_run",
            in: "query",
            schema: { type: "boolean" },
          }),
        },
        'create-thing: unsupported in this runtime: server-side "dry_run" parameter',
      ],
      [
        "a query parameter that is not a scalar",
        {
          "create-thing": withParameters({
            name: "filter",
            in: "query",
            schema: { type: "object" },
          }),
        },
        'create-thing: unsupported in this runtime: query parameter "filter" is not a scalar',
      ],
      [
        "a secret query parameter",
        {
          "create-thing": withParameters({
            name: "pin",
            in: "query",
            schema: { type: "string", writeOnly: true },
          }),
        },
        'create-thing: unsupported in this runtime: query parameter "pin" is a secret, and the dry-run preview masks only body fields',
      ],
      [
        "a query parameter whose flag is not kebab-case",
        {
          "create-thing": withParameters({
            name: "page.size",
            in: "query",
            schema: { type: "string" },
          }),
        },
        'create-thing: flag "page.size" must be lowercase kebab-case',
      ],
      [
        "a path parameter whose argument is not kebab-case",
        {
          "create-thing": withParameters({
            name: "slug.name",
            in: "path",
            required: true,
            schema: { type: "string" },
          }),
        },
        'create-thing: argument "slug.name" must be lowercase kebab-case',
      ],
      [
        "a request body that is not JSON",
        {
          "create-thing": operation({
            ...create,
            requestBody: { content: { "text/plain": { schema: { type: "string" } } } },
          }),
        },
        "create-thing: unsupported in this runtime: request body (text/plain) is not a JSON object",
      ],
      [
        "a server-side dry_run body field",
        {
          "create-thing": operation({
            ...create,
            requestBody: envelope({ dry_run: { type: "boolean" } }),
          }),
        },
        'create-thing: unsupported in this runtime: server-side "dry_run" body field',
      ],
      [
        "a nested body field named like a path parameter",
        {
          "create-thing": operation({
            ...create,
            parameters: [
              ref,
              { name: "version", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: envelope({ version: { type: "object", properties: {} } }),
          }),
        },
        'create-thing: "version" is used by more than one of: path parameter, header parameter, query parameter, body field',
      ],
    ])("rejects %s", (_label, operations, problem) => {
      const result = derive(operations);

      expect(result.problems).toContain(problem);
    });

    it("rejects path-item parameters on a generated operation", () => {
      const result = deriveApiCommands({
        spec: {
          paths: {
            "/v1/projects/{ref}/create-thing": {
              parameters: [ref],
              post: { operationId: "create-thing", ...operation({ ...create, parameters: [] }) },
            },
          },
        },
        generated: ["create-thing"],
        nouns: { thing: thingNoun },
        operationIdMap: { "create-thing": "v2EnableWarehouse" },
        handWrittenRoots: new Set(),
      });

      expect(result.problems).toContain(
        "create-thing: unsupported in this runtime: path-item parameters on /v1/projects/{ref}/create-thing; declare them on the operation",
      );
    });

    it("rejects an operation that the typed client does not have", () => {
      const result = derive({ "create-thing": operation(create) }, undefined, {
        overrides: { operationIdMap: {} },
      });

      expect(result.problems).toEqual([
        "create-thing: operation is missing from the typed client; regenerate @supabase/api",
      ]);
    });
  });

  describe("hand-written commands", () => {
    it("rejects a noun named like a hand-written root command", () => {
      const result = derive({ "create-thing": operation(create) }, undefined, {
        overrides: { handWrittenRoots: new Set(["thing"]) },
      });

      expect(result.problems).toContain('noun "thing" is already a hand-written command');
    });

    it("requires a description for each generated sub-group", () => {
      const result = derive(
        {
          "create-thing": operation({ "x-operation": { group: "thing.sub", method: "create" } }),
        },
        undefined,
        {
          overrides: {
            nouns: { thing: { description: "Manage things", experimental: "warehouse" } },
          },
        },
      );

      expect(result.problems).toContain(
        'create-thing: group "sub" has no description in the nouns table',
      );
    });
  });

  describe("generated operations", () => {
    const named = operation({ "x-operation": { group: "thing", method: "create" } });

    it("ignores x-operation on an operation that is not generated, even when it is invalid", () => {
      const result = derive(
        {
          "create-thing": named,
          "create-other": operation({
            "x-operation": { group: "other", method: "frobnicate", bogus: 1 },
          }),
        },
        ["create-thing"],
      );

      expect(result.problems).toEqual([]);
      expect(result.entries.map((entry) => entry.operationId)).toEqual(["create-thing"]);
    });

    it("rejects a generated operation that is missing from the spec", () => {
      const result = derive({ "create-thing": named }, ["create-thing", "missing-thing"]);

      expect(result.problems).toEqual([
        "missing-thing: generated operation has no operation in the spec",
      ]);
    });
  });
});
