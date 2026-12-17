import { describe, expect, it } from "@effect/vitest";
import openApiSpec from "@supabase/api/openapi.json";
import { Option } from "effect";
import { apiCommands } from "../../commands/api/generated.ts";
import type { SearchHints } from "../../command-internal/search-hints.ts";
import { allFeaturesRoot, hintedCommands, type StackBackend } from "./hint-tree.ts";

const BACKENDS: ReadonlyArray<StackBackend> = ["legacy", "stack"];
const MAX_COMMAND_INTENTS = 6;
const MIN_COMMAND_INTENTS = 2;
const MAX_COMMAND_KEYWORDS = 8;
const MAX_FLAG_INTENTS = 3;
const MAX_FLAG_KEYWORDS = 5;
const MAX_INTENT_LENGTH = 80;

const repeated = (texts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  return texts.filter((text) => {
    const key = text.toLowerCase();
    const isRepeat = seen.has(key);
    seen.add(key);
    return isRepeat;
  });
};

const hintsOf = (hints: Option.Option<SearchHints>): SearchHints =>
  Option.getOrElse(hints, () => ({ intents: [], keywords: [] }));

describe("search hints on the top-level aliases of the stack backend", () => {
  const commands = hintedCommands(allFeaturesRoot("stack"));
  const intentsAt = (path: string) =>
    hintsOf(commands.find((command) => command.path === path)?.hints ?? Option.none()).intents;

  it("adds the named-stack and runtime intents to start", () => {
    expect(intentsAt("start")).toEqual(
      expect.arrayContaining([
        "create a named local stack for this project",
        "choose Docker, Podman or native to run local services",
      ]),
    );
  });

  it("keeps the data-preserving wording on stop and drops the wipe intent", () => {
    expect(intentsAt("stop")).toContain("stop a named stack but keep its data");
    expect(intentsAt("stop").filter((intent) => intent.includes("wipe"))).toEqual([]);
  });
});

describe.each(BACKENDS)("search hints on the %s backend tree", (backend) => {
  const commands = hintedCommands(allFeaturesRoot(backend));

  it("covers every visible command and group", () => {
    const unhinted = commands.filter(({ hints }) => Option.isNone(hints)).map(({ path }) => path);

    expect(commands.length).toBeGreaterThan(150);
    expect(unhinted).toEqual([]);
  });

  it("keeps every command and group within the per-command budget", () => {
    const problems = commands.flatMap(({ path, hints }) => {
      const { intents, keywords } = hintsOf(hints);
      return [
        ...(intents.length < MIN_COMMAND_INTENTS || intents.length > MAX_COMMAND_INTENTS
          ? [`${path}: ${intents.length} intents`]
          : []),
        ...(keywords.length > MAX_COMMAND_KEYWORDS ? [`${path}: ${keywords.length} keywords`] : []),
        ...intents
          .filter((intent) => intent.length > MAX_INTENT_LENGTH)
          .map((intent) => `${path}: intent over ${MAX_INTENT_LENGTH} characters: ${intent}`),
        ...[...intents, ...keywords]
          .filter((text) => text.trim() !== text || text === "")
          .map((text) => `${path}: blank or untrimmed hint "${text}"`),
        ...repeated(intents).map((text) => `${path}: repeated intent "${text}"`),
        ...repeated(keywords).map((text) => `${path}: repeated keyword "${text}"`),
      ];
    });

    expect(problems).toEqual([]);
  });

  it("keeps every flag hint within the per-flag budget", () => {
    const problems = commands.flatMap(({ path, flags }) =>
      flags.flatMap(({ name, hints }) => {
        const { intents, keywords } = hintsOf(hints);
        return [
          ...(Option.isSome(hints) && intents.length === 0
            ? [`${path} --${name}: no intents`]
            : []),
          ...(intents.length > MAX_FLAG_INTENTS
            ? [`${path} --${name}: ${intents.length} intents`]
            : []),
          ...(keywords.length > MAX_FLAG_KEYWORDS
            ? [`${path} --${name}: ${keywords.length} keywords`]
            : []),
          ...intents
            .filter((intent) => intent.length > MAX_INTENT_LENGTH)
            .map(
              (intent) =>
                `${path} --${name}: intent over ${MAX_INTENT_LENGTH} characters: ${intent}`,
            ),
          ...[...intents, ...keywords]
            .filter((text) => text.trim() !== text || text === "")
            .map((text) => `${path} --${name}: blank or untrimmed hint "${text}"`),
          ...repeated(intents).map((text) => `${path} --${name}: repeated intent "${text}"`),
          ...repeated(keywords).map((text) => `${path} --${name}: repeated keyword "${text}"`),
        ];
      }),
    );

    expect(problems).toEqual([]);
  });

  it("keeps the hints of wrapped production flags", () => {
    const dataOnly = commands
      .find(({ path }) => path === "db dump")
      ?.flags.find(({ name }) => name === "data-only");

    expect(dataOnly === undefined ? undefined : Option.isSome(dataOnly.hints)).toBe(true);
  });

  it("lists the flags a command inherits from its parent groups", () => {
    const flagNames = (path: string) =>
      commands.find((command) => command.path === path)?.flags.map(({ name }) => name) ?? [];

    expect(flagNames("db schema declarative sync")).toEqual(
      expect.arrayContaining(["no-cache", "strict-coverage"]),
    );
  });

  it("marks a group with an optional subcommand as runnable", () => {
    const byPath = (path: string) => commands.find((command) => command.path === path);

    expect(byPath("logs")).toMatchObject({ hasSubcommands: true, runnable: true });
    expect(byPath("db")).toMatchObject({ hasSubcommands: true, runnable: false });
    expect(byPath("db dump")).toMatchObject({ hasSubcommands: false, runnable: true });
  });

  it("keeps the vocabulary both backends share on the top-level start and stop", () => {
    const hintsAt = (path: string) =>
      hintsOf(commands.find((command) => command.path === path)?.hints ?? Option.none());

    expect(hintsAt("start").intents).toContain("boot the local development stack");
    expect(hintsAt("stop").intents).toContain("shut down the local stack");
  });

  it("gives each generated command the x-search-hints of its operation", () => {
    const authored = new Map<string, unknown>(
      Object.values(openApiSpec.paths).flatMap((pathItem) =>
        Object.values(pathItem).flatMap((operation) =>
          typeof operation === "object" && operation !== null && "operationId" in operation
            ? [[String(operation.operationId), Reflect.get(operation, "x-search-hints")] as const]
            : [],
        ),
      ),
    );
    const mismatches = apiCommands.flatMap(({ command, operationId }) => {
      const expected = authored.get(operationId) as
        | { readonly intents: ReadonlyArray<string>; readonly keywords?: ReadonlyArray<string> }
        | undefined;
      const actual = commands.find(({ path }) => path === command.join(" "))?.hints;
      return expected !== undefined &&
        actual !== undefined &&
        Option.isSome(actual) &&
        JSON.stringify(actual.value) ===
          JSON.stringify({ intents: expected.intents, keywords: expected.keywords ?? [] })
        ? []
        : [command.join(" ")];
    });

    expect(apiCommands.length).toBeGreaterThan(10);
    expect(mismatches).toEqual([]);
  });

  it("gives each generated flag the x-search-hints of its parameter or body property", () => {
    const record = (value: unknown): Record<string, unknown> =>
      typeof value === "object" && value !== null ? Object(value) : {};
    const resolve = (node: unknown): Record<string, unknown> => {
      const ref = record(node)["$ref"];
      return typeof ref === "string"
        ? resolve(
            ref
              .slice(2)
              .split("/")
              .reduce<unknown>((current, segment) => record(current)[segment], openApiSpec),
          )
        : record(node);
    };
    const operationOf = (operationId: string) =>
      Object.values(openApiSpec.paths)
        .flatMap((pathItem) => Object.values(pathItem))
        .map(record)
        .find((operation) => operation["operationId"] === operationId) ?? {};
    /** The properties of the envelope's attributes; an `anyOf` of branches that share them reads from its first. */
    const attributesOf = (operation: Record<string, unknown>) => {
      const body = record(
        record(resolve(record(operation["requestBody"])["content"])["application/json"])["schema"],
      );
      const attributes = resolve(record(record(resolve(body)["properties"])["data"])["properties"]);
      const field = resolve(attributes["attributes"]);
      return record(
        record(Array.isArray(field["anyOf"]) ? resolve(field["anyOf"][0]) : field)["properties"],
      );
    };

    let hinted = 0;
    const mismatches = apiCommands.flatMap(({ command, operationId, bindings, flags }) => {
      const operation = operationOf(operationId);
      const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
      return flags.flatMap(({ name }) => {
        const binding = bindings.find(
          (candidate) => candidate.source === "flag" && candidate.flag === name,
        );
        const authored =
          binding?.location === "query"
            ? parameters.map(record).find((parameter) => parameter["name"] === binding.name)
            : binding?.location === "body"
              ? resolve(attributesOf(operation)[binding.name])
              : undefined;
        const expected = record(authored)["x-search-hints"] as
          | { readonly intents: ReadonlyArray<string>; readonly keywords?: ReadonlyArray<string> }
          | undefined;
        const actual = commands
          .find(({ path }) => path === command.join(" "))
          ?.flags.find((flag) => flag.name === name)?.hints;
        if (expected !== undefined) hinted += 1;
        const matches =
          expected === undefined
            ? actual !== undefined && Option.isNone(actual)
            : actual !== undefined &&
              Option.isSome(actual) &&
              JSON.stringify(actual.value) ===
                JSON.stringify({ intents: expected.intents, keywords: expected.keywords ?? [] });
        return matches ? [] : [`${command.join(" ")} --${name}`];
      });
    });

    expect(hinted).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
  });
});
