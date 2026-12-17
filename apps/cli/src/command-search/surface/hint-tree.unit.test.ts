import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import { commandPolicies, type ApiCommandPolicy } from "../../commands/api/api-command-policy.ts";
import { apiCommands } from "../../commands/api/generated.ts";
import type { SearchHints, SearchHintsInput } from "../../command-internal/search-hints.ts";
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

  it("keeps the vocabulary both backends share on the top-level start and stop", () => {
    const intentsAt = (path: string) =>
      hintsOf(commands.find((command) => command.path === path)?.hints ?? Option.none()).intents;

    expect(intentsAt("start")).toContain("boot the local development stack");
    expect(intentsAt("stop")).toContain("shut down the local stack");
  });

  it("gives each generated command and flag the hints of its CLI policy", () => {
    const policies: ReadonlyMap<string, ApiCommandPolicy> = new Map(
      Object.entries(commandPolicies),
    );
    const asHints = (input: SearchHintsInput | undefined) =>
      input === undefined
        ? Option.none()
        : Option.some({ intents: input.intents, keywords: input.keywords ?? [] });
    const hinted: Array<string> = [];
    const mismatches = apiCommands.flatMap(({ command, operationId, flags }) => {
      const path = command.join(" ");
      const policy = policies.get(operationId);
      const tree = commands.find((candidate) => candidate.path === path);
      const strayFlags = Object.keys(policy?.flagSearchHints ?? {}).filter(
        (name) => !flags.some((flag) => flag.name === name),
      );
      return [
        ...(tree !== undefined &&
        JSON.stringify(tree.hints) === JSON.stringify(asHints(policy?.searchHints))
          ? []
          : [path]),
        ...strayFlags.map((name) => `${path} --${name} is not a flag`),
        ...flags.flatMap(({ name }) => {
          const expected = policy?.flagSearchHints?.[name];
          const actual = tree?.flags.find((flag) => flag.name === name)?.hints;
          if (expected !== undefined) hinted.push(`${path} --${name}`);
          return JSON.stringify(actual) === JSON.stringify(asHints(expected))
            ? []
            : [`${path} --${name}`];
        }),
      ];
    });

    expect(mismatches).toEqual([]);
    expect(hinted.toSorted()).toEqual([
      "warehouse enable --destination-project-ref",
      "warehouse inspect capacity --attributes",
      "warehouse inspect capacity --interval",
      "warehouse inspect ingestion-stats --attributes",
      "warehouse inspect ingestion-stats --interval",
      "warehouse inspect query-stats --attributes",
      "warehouse inspect query-stats --interval",
      "warehouse inspect storage-stats --attributes",
      "warehouse inspect storage-stats --interval",
      "warehouse tables layout update --reset-table",
    ]);
  });
});
