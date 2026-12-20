import { describe, expect, it } from "@effect/vitest";
import type { SearchEntry, SearchFlag } from "../surface/surface.schema.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";
import { admittedCommands, searchFlags } from "./flags.ts";
import { userTerms } from "./query.ts";
import { matchCommands } from "./rank.ts";

const lang: SearchFlag = {
  name: "lang",
  description: "Language of the generated types",
  choices: ["typescript", "dart", "swift"],
};

const genTypes = entry("gen types", { summary: "Generate types from the database", flags: [lang] });
const dbPush = entry("db push", { summary: "Push local migrations" });
/** Commands that do not mention "dart", so it is in under 30% of the entries and counts as distinctive. */
const others = [
  dbPush,
  entry("db pull", { summary: "Pull the remote schema" }),
  entry("login", { summary: "Log in" }),
];

const shown = (entries: ReadonlyArray<SearchEntry>, query: string) => {
  const outcome = searchIndex(indexOf(entries), query, { limit: 10 });
  return {
    matches: outcome.matches.map(({ entry: match, flags }) => [
      match.path.join(" "),
      flags.map(({ flag, value }) => [flag.name, value]),
    ]),
    confident: outcome.confident,
  };
};

describe("command search flag admission", () => {
  it("finds a command through a choice value that nothing else of the command matches", () => {
    expect(shown([genTypes, ...others], "dart")).toEqual({
      matches: [["gen types", [["lang", "dart"]]]],
      confident: true,
    });
  });

  it("scores an admitted command at a sixth of its flag's score, and a group at 0.8 of that", () => {
    const index = indexOf([
      genTypes,
      entry("logs", {
        hasSubcommands: true,
        flags: [{ name: "service", description: "Service to read", choices: ["dart", "go"] }],
      }),
      entry("logs tail", { summary: "Stream log lines" }),
    ]);
    const terms = userTerms("dart", index.vocabulary);
    const flagHits = searchFlags(index, terms);
    const flagScore = (name: string) => flagHits.find(({ flag }) => flag.name === name)?.score;

    const ranked = matchCommands(index, terms, admittedCommands(index, flagHits, terms));

    // The command index weighs a flag name 0.5 where the flag index weighs it 3, a sixth; a group
    // weighs 0.8 of a command.
    expect(ranked.map(({ indexed, score }) => [indexed.key, score])).toEqual(
      expect.arrayContaining([
        ["gen types", expect.closeTo((flagScore("lang") ?? 0) / 6, 10)],
        ["logs", expect.closeTo(((flagScore("service") ?? 0) * 0.8) / 6, 10)],
      ]),
    );
    expect(ranked).toHaveLength(2);
  });

  it("ranks a command whose own text matches ahead of one only a flag admits", () => {
    // "dart" is in `flutter init`'s summary, weighed 2, and in a choice of `gen types --lang`,
    // weighed 3 by the flag index and a sixth of that, 0.5, once admitted. Both fields are three
    // words long and hold the only "dart" of their index, so the summary match leads.
    const flutterInit = entry("flutter init", { summary: "Start a dart project" });

    expect(shown([genTypes, flutterInit, ...others], "dart").matches).toEqual([
      ["flutter init", []],
      ["gen types", [["lang", "dart"]]],
    ]);
  });

  it("leaves out a group its flag admits when a command under it matches, like any group that does not run on its own", () => {
    const logs = entry("logs", {
      runnable: false,
      hasSubcommands: true,
      flags: [{ name: "service", description: "Service to read", choices: ["dart", "go"] }],
    });
    const tail = (summary: string) => entry("logs tail", { summary });

    expect(shown([logs, tail("Stream dart logs"), ...others], "dart").matches).toEqual([
      ["logs tail", []],
    ]);
    expect(shown([logs, tail("Stream log lines"), ...others], "dart").matches).toEqual([
      ["logs", [["service", "dart"]]],
    ]);
  });

  it("does not admit a command on a flag's description or hints alone", () => {
    const hinted = entry("gen types", {
      summary: "Generate types from the database",
      flags: [
        {
          ...lang,
          hints: { intents: ["choose the output language"], keywords: [] },
        },
      ],
    });

    expect(shown([hinted, ...others], "language").matches).toEqual([]);
  });

  it("orders commands admitted at one score by path and is not confident between them", () => {
    const entries = ["zulu gen", "alpha gen"].map((path) =>
      entry(path, { summary: "Generate code", flags: [lang] }),
    );
    const all = [...entries, ...others];
    const expected = {
      matches: [
        ["alpha gen", [["lang", "dart"]]],
        ["zulu gen", [["lang", "dart"]]],
      ],
      confident: false,
    };

    expect(shown(all, "dart")).toEqual(expected);
    expect(shown(all.toReversed(), "dart")).toEqual(expected);
  });
});
