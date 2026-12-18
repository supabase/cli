import { describe, expect, it } from "@effect/vitest";
import { itemAt } from "./build-index.ts";
import { entry, indexOf } from "./engine.test-helper.ts";
import { userTerms } from "./query.ts";
import { rankCommands } from "./rank.ts";

const keysFor = (entries: Parameters<typeof indexOf>[0], query: string) => {
  const index = indexOf(entries);
  return rankCommands(index, userTerms(query, index.vocabulary)).map(({ indexed }) => indexed.key);
};

describe("command search ranking", () => {
  const database = [
    entry("db", {
      hasSubcommands: true,
      summary: "Manage the database",
      hints: { intents: ["database tools"], keywords: ["database"] },
    }),
    entry("db reset", { summary: "Reset the database" }),
    entry("db push", { summary: "Send migrations upstream" }),
  ];

  it("ranks a leaf ahead of its group when both match", () => {
    const index = indexOf(database);
    const [first] = index.commands.search("database");

    expect(itemAt(index.entries, first?.id)?.key).toBe("db");
    expect(keysFor(database, "database")).toEqual(["db reset", "db"]);
  });

  it("leads with a group when none of its leaves match", () => {
    const storage = [
      entry("storage", { hasSubcommands: true, summary: "Manage object storage buckets" }),
      entry("storage ls", { summary: "List files" }),
      entry("storage cp", { summary: "Copy files" }),
    ];

    expect(keysFor(storage, "buckets")).toEqual(["storage"]);
  });

  it("orders equal scores by path, whatever the shard order", () => {
    const widgets = [
      entry("charlie go", { summary: "Manage widgets" }),
      entry("alpha go", { summary: "Manage widgets" }),
      entry("bravo go", { summary: "Manage widgets" }),
    ];
    const ordered = (entries: typeof widgets) => {
      const index = indexOf(entries);
      return rankCommands(index, userTerms("widgets", index.vocabulary)).map(
        ({ indexed }) => indexed.key,
      );
    };
    const expected = ["alpha go", "bravo go", "charlie go"];

    expect(ordered(widgets)).toEqual(expected);
    expect(ordered(widgets.toReversed())).toEqual(expected);
  });

  it("ranks only the active backend's variant of a path", () => {
    const entries = [
      entry("start", { summary: "Start the local stack", selection: "legacy" }),
      entry("start", { summary: "Start a named local stack", selection: "stack" }),
      entry("status", { summary: "Show the local stack status" }),
    ];
    const shown = (selection: "legacy" | "stack") => {
      const index = indexOf(entries, selection);
      return rankCommands(index, userTerms("start local stack", index.vocabulary)).map(
        ({ indexed }) => [indexed.key, indexed.entry.selection],
      );
    };

    expect(shown("legacy")).toEqual([
      ["start", "legacy"],
      ["status", "all"],
    ]);
    expect(shown("stack")).toEqual([
      ["start", "stack"],
      ["status", "all"],
    ]);
  });

  it("finds a generated API command by the words of its operation id", () => {
    const withId = entry("data fetch", {
      summary: "Fetch one record",
      api: { operationId: "v2-get-warehouse-connection" },
    });
    const withoutId = entry("data fetch", { summary: "Fetch one record" });
    const found = (shown: typeof withId) => {
      const index = indexOf([shown, entry("login", { summary: "Log in" })]);
      return rankCommands(index, userTerms("warehouse connection", index.vocabulary)).map(
        ({ indexed }) => indexed.key,
      );
    };

    expect(found(withId)).toEqual(["data fetch"]);
    expect(found(withoutId)).toEqual([]);
  });
});
