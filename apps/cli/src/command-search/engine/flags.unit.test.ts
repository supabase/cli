import { describe, expect, it } from "@effect/vitest";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";

describe("command search flags", () => {
  it("places a command's matching flags under it, at most two", () => {
    const index = indexOf([
      entry("db push", {
        summary: "Push local migrations",
        flags: [
          { name: "include-all", description: "Include all migrations" },
          { name: "dry-run", description: "Print the migrations without applying them" },
          { name: "skip-vault", description: "Skip migrations that touch the vault" },
        ],
      }),
    ]);

    const outcome = searchIndex(index, "push migrations dry", { limit: 10 });

    expect(outcome.matches.map(({ entry: shown }) => shown.path.join(" "))).toEqual(["db push"]);
    const names = outcome.matches[0]?.flags.map(({ flag }) => flag.name);
    expect(names).toHaveLength(2);
    expect(names?.[0]).toBe("dry-run");
    expect(["include-all", "skip-vault"]).toContain(names?.[1]);
  });

  it("attaches a distinctive choice value to its flag", () => {
    const index = indexOf([
      entry("gen types", {
        summary: "Generate types from the database",
        flags: [
          {
            name: "lang",
            description: "Language of the generated types",
            choices: ["typescript", "go", "swift", "python"],
          },
        ],
      }),
    ]);

    const [match] = searchIndex(index, "generate python types", { limit: 10 }).matches;

    expect(match?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([["lang", "python"]]);
  });

  it("orders flags with equal scores by name, whatever their order in the command", () => {
    const flagNames = (names: ReadonlyArray<string>) => {
      const index = indexOf([
        entry("db push", {
          summary: "Show widgets",
          flags: names.map((name) => ({ name, description: "Show widgets" })),
        }),
      ]);
      const [match] = searchIndex(index, "widgets", { limit: 10 }).matches;
      return match?.flags.map(({ flag }) => flag.name);
    };

    expect(flagNames(["zulu", "alpha"])).toEqual(["alpha", "zulu"]);
    expect(flagNames(["alpha", "zulu"])).toEqual(["alpha", "zulu"]);
  });
});
