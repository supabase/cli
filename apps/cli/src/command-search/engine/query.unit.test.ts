import { describe, expect, it } from "@effect/vitest";
import { entry, indexOf } from "./engine.test-helper.ts";
import { userTerms } from "./query.ts";
import { rankCommands } from "./rank.ts";

describe("command search query terms", () => {
  it("joins log in into login when login is a command word", () => {
    const withLogin = indexOf([entry("login"), entry("logout")]);
    const withoutLogin = indexOf([entry("logout")]);

    expect(userTerms("log in to supabase", withLogin.vocabulary)).toEqual(["login", "supabase"]);
    expect(userTerms("log in to supabase", withoutLogin.vocabulary)).toEqual(["log", "supabase"]);
  });

  it("expands undo to down but never down to undo", () => {
    const index = indexOf([
      entry("migration down", { summary: "Remove the latest migration" }),
      entry("tools rewind", { summary: "Undo the last change" }),
    ]);
    const keys = (query: string) =>
      rankCommands(index, userTerms(query, index.vocabulary))
        .map(({ indexed }) => indexed.key)
        .toSorted();

    expect(keys("undo")).toEqual(["migration down", "tools rewind"]);
    expect(keys("down")).toEqual(["migration down"]);
  });
});
