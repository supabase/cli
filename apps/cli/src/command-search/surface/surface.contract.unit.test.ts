import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { searchSurfaceShards } from "../../../contract/surface/manifest.ts";
import { commandPolicies, type ApiCommandPolicy } from "../../commands/api/api-command-policy.ts";
import { apiCommands } from "../../commands/api/generated.ts";
import type { SearchHintsInput } from "../../command-internal/search-hints.ts";
import { isStopword, tokenize } from "../engine/text.ts";
import { basicQueries } from "../eval/queries/basic.ts";
import { coverageQueries } from "../eval/queries/coverage.ts";
import { paraphraseQueries } from "../eval/queries/paraphrase.ts";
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

const MIN_COPIED_QUERY_TERMS = 3;

/** Reviewed: the usual name of a backup feature, which a hint may use whatever a query says. */
const ALLOWED_QUERY_COPIES: ReadonlySet<string> = new Set(["point time recovery"]);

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

const significantTerms = (text: string): ReadonlyArray<string> =>
  tokenize(text).filter((term) => !isStopword(term));

const containsTerms = (haystack: ReadonlyArray<string>, needle: ReadonlyArray<string>): boolean =>
  haystack.some((_term, at) => needle.every((term, offset) => haystack[at + offset] === term));

/** The queries of three or more terms that a hint text repeats whole, as a run of its own terms. */
const copiedQueries = (
  hintTexts: ReadonlyArray<string>,
  queries: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const hints = hintTexts.map(significantTerms);
  return queries.filter((query) => {
    const terms = significantTerms(query);
    return (
      terms.length >= MIN_COPIED_QUERY_TERMS &&
      !ALLOWED_QUERY_COPIES.has(terms.join(" ")) &&
      hints.some((hint) => containsTerms(hint, terms))
    );
  });
};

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

  it("marks the variants only the stack backend shows as experimental", () => {
    const stackOnly = allEntries.filter(({ selection }) => selection === "stack");

    expect(stackOnly.map(pathOf)).toEqual(expect.arrayContaining(["start", "status", "stop"]));
    expect(stackOnly.filter(({ stability }) => stability !== "experimental").map(pathOf)).toEqual(
      [],
    );
  });

  it("does not offer the global stack selector on a command both backends share", () => {
    expect(entryAt("legacy", "db dump")?.flags?.map(({ name }) => name)).not.toContain("stack");
  });

  it("gives every runnable command a target and no group one", () => {
    const wrong = allEntries.filter((entry) => entry.runnable !== (entry.target !== undefined));

    expect(wrong.map(pathOf)).toEqual([]);
  });

  it("names only listed flags in what changes a command's impact", () => {
    const unknown = allEntries.flatMap(({ path, flags, impact }) =>
      (impact?.when ?? [])
        .filter(({ flag }) => !(flags ?? []).some(({ name }) => name === flag))
        .map(({ flag }) => `${path.join(" ")} --${flag}`),
    );

    expect(unknown).toEqual([]);
    expect(entryAt("legacy", "stop")?.impact?.when).toEqual([
      { flag: "no-backup", impact: "destructive" },
    ]);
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

  describe("the eval queries", () => {
    const queries = [basicQueries, paraphraseQueries, coverageQueries].flatMap(({ queries: own }) =>
      own.map(({ q }) => q),
    );

    it("are not copied into a hint", () => {
      const hintTexts = allEntries.flatMap(({ hints, flags }) =>
        [
          hints,
          ...(flags ?? []).flatMap((flag) => (flag.hints === undefined ? [] : [flag.hints])),
        ].flatMap(({ intents, keywords }) => [...intents, ...keywords]),
      );

      expect(copiedQueries(hintTexts, queries)).toEqual([]);
    });

    it("are found in a hint only when it repeats three or more of their terms whole and in order", () => {
      const repeats = (hint: string, query: string) => copiedQueries([hint], [query]).length === 1;

      expect(repeats("recover data from yesterday's backup", "recover data from yesterday")).toBe(
        true,
      );
      expect(repeats("recover data from yesterday's backup", "recover yesterday data")).toBe(false);
      expect(repeats("recovered data yesterday", "recover data yesterday")).toBe(false);
      expect(repeats("recover data yesterday", "recover data")).toBe(false);
    });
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
    const policies: ReadonlyMap<string, ApiCommandPolicy> = new Map(
      Object.entries(commandPolicies),
    );
    const asHints = (input: SearchHintsInput | undefined): SearchHintSet | undefined =>
      input === undefined ? undefined : { intents: input.intents, keywords: input.keywords ?? [] };

    describe.each(["legacy", "stack"] as const)("under the %s backend", (selection) => {
      it("carries the hints of its CLI policy, and its operation id", () => {
        const mismatches = apiCommands.flatMap(({ command, operationId }) => {
          const entry = entryAt(selection, command.join(" "));
          const expected = asHints(policies.get(operationId)?.searchHints);
          return entry !== undefined &&
            JSON.stringify(entry.hints) === JSON.stringify(expected) &&
            entry.api?.operationId === operationId
            ? []
            : [command.join(" ")];
        });

        expect(apiCommands.length).toBeGreaterThan(10);
        expect(mismatches).toEqual([]);
      });

      it("gives each flag the hints of its CLI policy, and no flag a stray hint", () => {
        const hinted: Array<string> = [];
        const mismatches = apiCommands.flatMap(({ command, operationId, flags }) => {
          const path = command.join(" ");
          const entry = entryAt(selection, path);
          const authored = policies.get(operationId)?.flagSearchHints ?? {};
          return [
            ...Object.keys(authored)
              .filter((name) => !flags.some((flag) => flag.name === name))
              .map((name) => `${path} --${name} is not a flag`),
            ...flags.flatMap(({ name }) => {
              const flag = entry?.flags?.find((candidate) => candidate.name === name);
              const expected = asHints(authored[name]);
              if (expected !== undefined) hinted.push(`${path} --${name}`);
              return flag !== undefined && JSON.stringify(flag.hints) === JSON.stringify(expected)
                ? []
                : [`${path} --${name}`];
            }),
          ];
        });

        expect(mismatches).toEqual([]);
        expect(hinted.length).toBeGreaterThan(0);
      });
    });
  });
});
