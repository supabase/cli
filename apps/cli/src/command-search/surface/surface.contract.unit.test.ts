import { describe, expect, it } from "@effect/vitest";
import openApiSpec from "@supabase/api/openapi.json";
import { Effect, Schema } from "effect";
import { searchSurfaceShards } from "../../../contract/surface/manifest.ts";
import { apiCommands } from "../../commands/api/generated.ts";
import {
  SearchSurfaceShard,
  type SearchEntry,
  type SearchHintSet,
  type SearchSelection,
} from "./surface.schema.ts";

/** Proxy for the binary growth of embedding the surface once the engine loads it; raising it is a reviewed change. */
const MAX_MINIFIED_SURFACE_BYTES = 215_000;
const MAX_COMMAND_INTENTS = 6;
const MIN_COMMAND_INTENTS = 2;
const MAX_COMMAND_KEYWORDS = 8;
const MAX_FLAG_INTENTS = 3;
const MAX_FLAG_KEYWORDS = 5;
const MAX_INTENT_LENGTH = 80;

const decodeShard = Schema.decodeUnknownEffect(SearchSurfaceShard);

const repeated = (texts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  return texts.filter((text) => {
    const key = text.toLowerCase();
    const isRepeat = seen.has(key);
    seen.add(key);
    return isRepeat;
  });
};

/** Blank, untrimmed and repeated texts of a hint set, each prefixed with where it is. */
const textProblems = (where: string, { intents, keywords }: SearchHintSet) => [
  ...[...intents, ...keywords]
    .filter((text) => text.trim() !== text || text === "")
    .map((text) => `${where}: blank or untrimmed hint "${text}"`),
  ...repeated(intents).map((text) => `${where}: repeated intent "${text}"`),
  ...repeated(keywords).map((text) => `${where}: repeated keyword "${text}"`),
  ...intents
    .filter((intent) => intent.length > MAX_INTENT_LENGTH)
    .map((intent) => `${where}: intent over ${MAX_INTENT_LENGTH} characters: ${intent}`),
];

const decoded = Effect.runSync(Effect.forEach(searchSurfaceShards, (shard) => decodeShard(shard)));
const allEntries = decoded.flatMap(({ entries }) => entries);

/** What `--help` shows under one backend selection. */
const entriesFor = (selection: Exclude<SearchSelection, "all">): ReadonlyArray<SearchEntry> =>
  allEntries.filter((entry) => entry.selection === "all" || entry.selection === selection);

const pathOf = (entry: SearchEntry) => entry.path.join(" ");

const entryAt = (selection: Exclude<SearchSelection, "all">, path: string) =>
  entriesFor(selection).find((entry) => pathOf(entry) === path);

describe("the committed command search surface", () => {
  it("decodes with the surface schema, one shard per top-level command", () => {
    expect(decoded.length).toBeGreaterThan(30);
    expect(decoded.filter(({ entries }) => entries.length === 0)).toEqual([]);
    expect(
      decoded.flatMap(({ noun, entries }) => entries.filter(({ path }) => path[0] !== noun)),
    ).toEqual([]);
    expect(new Set(decoded.map(({ noun }) => noun)).size).toBe(decoded.length);
  });

  it("stays within the size budget when minified", () => {
    const bytes = searchSurfaceShards
      .map((shard) => new TextEncoder().encode(JSON.stringify(shard)).length)
      .reduce((total, size) => total + size, 0);

    expect(bytes).toBeLessThanOrEqual(MAX_MINIFIED_SURFACE_BYTES);
  });

  describe.each(["legacy", "stack"] as const)("the %s backend", (selection) => {
    const entries = entriesFor(selection);

    it("has a path once, and hints on every command and group", () => {
      expect(entries.length).toBeGreaterThan(150);
      expect(repeated(entries.map(pathOf))).toEqual([]);
      expect(entries.filter(({ hints }) => hints.intents.length === 0)).toEqual([]);
    });

    it("keeps every command and group within the per-command hint budget", () => {
      const problems = entries.flatMap((entry) => {
        const { intents, keywords } = entry.hints;
        return [
          ...(intents.length < MIN_COMMAND_INTENTS || intents.length > MAX_COMMAND_INTENTS
            ? [`${pathOf(entry)}: ${intents.length} intents`]
            : []),
          ...(keywords.length > MAX_COMMAND_KEYWORDS
            ? [`${pathOf(entry)}: ${keywords.length} keywords`]
            : []),
          ...textProblems(pathOf(entry), entry.hints),
        ];
      });

      expect(problems).toEqual([]);
    });

    it("keeps every flag hint within the per-flag budget", () => {
      const problems = entries.flatMap((entry) =>
        (entry.flags ?? []).flatMap(({ name, hints }) => {
          if (hints === undefined) return [];
          const where = `${pathOf(entry)} --${name}`;
          return [
            ...(hints.intents.length === 0 ? [`${where}: no intents`] : []),
            ...(hints.intents.length > MAX_FLAG_INTENTS
              ? [`${where}: ${hints.intents.length} intents`]
              : []),
            ...(hints.keywords.length > MAX_FLAG_KEYWORDS
              ? [`${where}: ${hints.keywords.length} keywords`]
              : []),
            ...textProblems(where, hints),
          ];
        }),
      );

      expect(problems).toEqual([]);
    });
  });

  it("leaves out the deprecated commands that point users at `supabase logs`", () => {
    const paths = new Set(allEntries.map(pathOf));

    expect(paths.has("compute logs")).toBe(false);
    expect(paths.has("stack logs")).toBe(false);
    expect(paths.has("compute")).toBe(true);
    expect(paths.has("stack")).toBe(true);
  });

  it("gives every runnable command a target and no group one", () => {
    const wrong = allEntries.filter((entry) => entry.runnable !== (entry.target !== undefined));

    expect(wrong.map(pathOf)).toEqual([]);
  });

  it("keeps the hints of wrapped production flags", () => {
    const dataOnly = entryAt("legacy", "db dump")?.flags?.find(({ name }) => name === "data-only");

    expect(dataOnly?.hints).toBeDefined();
  });

  it("lists the flags a command inherits from its parent groups", () => {
    const names = entryAt("legacy", "db schema declarative sync")?.flags?.map(({ name }) => name);

    expect(names).toEqual(expect.arrayContaining(["no-cache", "strict-coverage"]));
  });

  it("marks a group with an optional subcommand as runnable", () => {
    expect(entryAt("legacy", "logs")).toMatchObject({ hasSubcommands: true, runnable: true });
    expect(entryAt("legacy", "db")).toMatchObject({ hasSubcommands: true, runnable: false });
    expect(entryAt("legacy", "db dump")).toMatchObject({ hasSubcommands: false, runnable: true });
  });

  it("records the gate of each experimental family and how to enable it", () => {
    const warehouse = decoded.find(({ noun }) => noun === "warehouse");

    expect(warehouse?.gates).toEqual([
      { feature: "warehouse", enable: expect.stringContaining("experimental.warehouse.enabled") },
    ]);
    expect(warehouse?.entries.filter(({ gate }) => gate !== "warehouse")).toEqual([]);
    expect(entryAt("legacy", "db push")).not.toHaveProperty("gate");
  });

  it("lists what the stack gate adds under both backends, marked with its gate", () => {
    const stack = decoded.find(({ noun }) => noun === "stack");

    expect(stack?.gates).toEqual([
      { feature: "stack", enable: expect.stringContaining("experimental.stack.enabled") },
    ]);
    expect(
      stack?.entries.filter(({ gate, selection }) => gate !== "stack" || selection !== "all"),
    ).toEqual([]);
    expect(entryAt("legacy", "stack start")).toBeDefined();
  });

  describe("the stack backend's top-level aliases", () => {
    it("adds the named-stack and runtime intents to start", () => {
      expect(entryAt("stack", "start")?.hints.intents).toEqual(
        expect.arrayContaining([
          "create a named local stack for this project",
          "choose Docker, Podman or native to run local services",
        ]),
      );
    });

    it("keeps the data-preserving wording on stop and drops the wipe intent", () => {
      const intents = entryAt("stack", "stop")?.hints.intents ?? [];

      expect(intents).toContain("stop a named stack but keep its data");
      expect(intents.filter((intent) => intent.includes("wipe"))).toEqual([]);
    });

    it("keeps the vocabulary both backends share on the top-level start and stop", () => {
      for (const selection of ["legacy", "stack"] as const) {
        expect(entryAt(selection, "start")?.hints.intents).toContain(
          "boot the local development stack",
        );
        expect(entryAt(selection, "stop")?.hints.intents).toContain("shut down the local stack");
      }
    });
  });

  describe("generated API commands", () => {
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
    const operations = Object.values(openApiSpec.paths)
      .flatMap((pathItem) => Object.values(pathItem))
      .map(record);
    const operationOf = (operationId: string) =>
      operations.find((operation) => operation["operationId"] === operationId) ?? {};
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
    const authoredHints = (value: unknown): SearchHintSet | undefined => {
      const hints = record(record(value)["x-search-hints"]);
      const intents = hints["intents"];
      const keywords = hints["keywords"];
      return Array.isArray(intents)
        ? {
            intents: intents.map(String),
            keywords: Array.isArray(keywords) ? keywords.map(String) : [],
          }
        : undefined;
    };

    describe.each(["legacy", "stack"] as const)("under the %s backend", (selection) => {
      it("carries the x-search-hints of its operation, and its operation id", () => {
        const mismatches = apiCommands.flatMap(({ command, operationId }) => {
          const entry = entryAt(selection, command.join(" "));
          const expected = authoredHints(operationOf(operationId));
          return expected !== undefined &&
            JSON.stringify(entry?.hints) === JSON.stringify(expected) &&
            entry?.api?.operationId === operationId
            ? []
            : [command.join(" ")];
        });

        expect(apiCommands.length).toBeGreaterThan(10);
        expect(mismatches).toEqual([]);
      });

      it("gives each flag the x-search-hints of its parameter or body property", () => {
        let hinted = 0;
        const mismatches = apiCommands.flatMap(({ command, operationId, bindings, flags }) => {
          const operation = operationOf(operationId);
          const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
          const entry = entryAt(selection, command.join(" "));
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
            const expected = authoredHints(authored);
            const flag = entry?.flags?.find((candidate) => candidate.name === name);
            if (expected !== undefined) hinted += 1;
            return flag !== undefined && JSON.stringify(flag.hints) === JSON.stringify(expected)
              ? []
              : [`${command.join(" ")} --${name}`];
          });
        });

        expect(hinted).toBeGreaterThan(0);
        expect(mismatches).toEqual([]);
      });
    });
  });
});
