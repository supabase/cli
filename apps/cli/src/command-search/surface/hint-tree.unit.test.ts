import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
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
});
