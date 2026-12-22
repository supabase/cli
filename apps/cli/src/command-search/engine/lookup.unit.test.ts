import { describe, expect, it } from "@effect/vitest";
import { committedIndex } from "./committed-index.test-helper.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";

describe("command search lookups", () => {
  describe("a query that types a command", () => {
    const index = indexOf([
      entry("start", { summary: "Boot the stack" }),
      entry("db start", { summary: "Start and start the database", description: "start start" }),
      entry("db", { runnable: false, hasSubcommands: true, summary: "Manage the database" }),
    ]);
    const first = (query: string) => {
      const { matches, confident } = searchIndex(index, query, { limit: 10 });
      return [matches[0]?.entry.path.join(" "), confident];
    };

    it.each([
      "start",
      "  Start ",
      "supabase start",
      "npx supabase start",
      "start --debug",
      "supabase start -x db",
    ])("puts that command first and is confident: %s", (query) => {
      expect(first(query)).toEqual(["start", true]);
    });

    it("needs the whole path and nothing else before the flags", () => {
      expect(first("start database")[0]).toBe("db start");
      expect(first("npx start database")[0]).toBe("db start");
    });

    it("does not treat a group that cannot run as a command", () => {
      expect(searchIndex(index, "db", { limit: 10 }).matches[0]?.entry.path).toEqual([
        "db",
        "start",
      ]);
    });

    it("is not confident when no match is asked for", () => {
      expect(searchIndex(index, "start", { limit: 0 })).toMatchObject({
        matches: [],
        confident: false,
      });
    });
  });

  describe.each(["legacy", "stack"] as const)("on the committed %s surface", (backend) => {
    const index = committedIndex(backend);
    const runnable = index.entries.filter(({ entry: { runnable: runs } }) => runs);

    it("finds every runnable command first and confidently by its own path", () => {
      const missed = runnable.flatMap(({ key }) => {
        const { matches, confident } = searchIndex(index, key, { limit: 1 });
        return confident && matches[0]?.entry.path.join(" ") === key ? [] : [key];
      });

      expect(runnable.length).toBeGreaterThan(150);
      expect(missed).toEqual([]);
    });
  });
});
