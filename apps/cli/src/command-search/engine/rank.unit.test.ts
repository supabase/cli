import { describe, expect, it } from "@effect/vitest";
import { entry, indexOf } from "./engine.test-helper.ts";
import { userTerms } from "./query.ts";
import { matchCommands, shownCommands } from "./rank.ts";

const shownFor = (index: ReturnType<typeof indexOf>, query: string) =>
  shownCommands(matchCommands(index, userTerms(query, index.vocabulary)));

const keysFor = (entries: Parameters<typeof indexOf>[0], query: string) =>
  shownFor(indexOf(entries), query).map(({ indexed }) => indexed.key);

const matchedKeys = (entries: Parameters<typeof indexOf>[0], query: string) => {
  const index = indexOf(entries);
  return matchCommands(index, userTerms(query, index.vocabulary)).map(({ indexed }) => indexed.key);
};

describe("command search ranking", () => {
  const database = [
    entry("db", {
      runnable: false,
      hasSubcommands: true,
      summary: "Manage the database",
      hints: { intents: ["database tools"], keywords: ["database"] },
    }),
    entry("db reset", { summary: "Reset the database" }),
    entry("db push", { summary: "Send migrations upstream" }),
  ];

  it("leaves a group out when a command under it matches, even when the group scores higher", () => {
    expect(matchedKeys(database, "database")).toEqual(["db", "db reset"]);
    expect(keysFor(database, "database")).toEqual(["db reset"]);
  });

  it("leaves a group out whichever of its commands it outscores", () => {
    // "database" is in each entry once: in `inspect bloat`'s intents (boost 3), in the `inspect`
    // group's summary (boost 2, times the 0.8 group boost) and in `inspect locks`' description
    // (boost 1). So the group scores between its two commands.
    const group = entry("inspect", {
      runnable: false,
      hasSubcommands: true,
      summary: "Inspect the database",
    });
    const bloat = entry("inspect bloat", {
      summary: "Show bloat",
      hints: { intents: ["database"], keywords: [] },
    });
    const locks = entry("inspect locks", {
      summary: "Show locks",
      description: "Locks in the database",
    });
    const inspect = [group, bloat, locks];

    expect(matchedKeys(inspect, "database")).toEqual(["inspect bloat", "inspect", "inspect locks"]);
    expect(keysFor(inspect, "database")).toEqual(["inspect bloat", "inspect locks"]);
    // Above its only command, or below it: left out either way.
    expect(matchedKeys([group, locks], "database")).toEqual(["inspect", "inspect locks"]);
    expect(keysFor([group, locks], "database")).toEqual(["inspect locks"]);
    expect(matchedKeys([group, bloat], "database")).toEqual(["inspect bloat", "inspect"]);
    expect(keysFor([group, bloat], "database")).toEqual(["inspect bloat"]);
  });

  it("keeps a group that runs on its own when a command under it matches", () => {
    const logs = [
      entry("logs", {
        hasSubcommands: true,
        summary: "View project logs",
        flags: [{ name: "level", description: "Lowest log level to show" }],
      }),
      entry("logs sources", { summary: "List the log sources" }),
    ];

    expect(keysFor(logs, "view logs")).toEqual(["logs", "logs sources"]);
  });

  it("leads with a group when none of its leaves match", () => {
    const storage = [
      entry("storage", {
        runnable: false,
        hasSubcommands: true,
        summary: "Manage object storage buckets",
      }),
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
    const ordered = (entries: typeof widgets) => keysFor(entries, "widgets");
    const expected = ["alpha go", "bravo go", "charlie go"];

    expect(ordered(widgets)).toEqual(expected);
    expect(ordered(widgets.toReversed())).toEqual(expected);
  });

  it("leaves the commands the stack gate adds out of the legacy index", () => {
    const entries = [
      entry("stack stop", { summary: "Stop the local stack", gate: "stack" }),
      entry("stop", { summary: "Stop the local stack" }),
    ];

    expect(keysFor(entries, "stop the local stack")).toEqual(["stop"]);
    expect(
      shownFor(indexOf(entries, "stack"), "stop the local stack").map(({ indexed }) => indexed.key),
    ).toEqual(["stack stop", "stop"]);
  });

  it("ranks only the active backend's variant of a path", () => {
    const entries = [
      entry("start", { summary: "Start the local stack", selection: "legacy" }),
      entry("start", { summary: "Start a named local stack", selection: "stack" }),
      entry("status", { summary: "Show the local stack status" }),
    ];
    const shown = (selection: "legacy" | "stack") => {
      return shownFor(indexOf(entries, selection), "start local stack").map(({ indexed }) => [
        indexed.key,
        indexed.entry.selection,
      ]);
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
      return keysFor([shown, entry("login", { summary: "Log in" })], "warehouse connection");
    };

    expect(found(withId)).toEqual(["data fetch"]);
    expect(found(withoutId)).toEqual([]);
  });
});
