import { describe, expect, it } from "@effect/vitest";
import type { SearchEntry, SearchFlag } from "../surface/surface.schema.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";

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

  it("ranks a command whose own text matches ahead of one only a flag admits", () => {
    // Both fields are three words long and hold the only "dart" of their index.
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
