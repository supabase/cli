import { describe, expect, it } from "@effect/vitest";
import { committedIndex } from "./committed-index.test-helper.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";
import { SHARED_FLAG_NAMES } from "./shared-flags.ts";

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

  describe("a query that types a command and its arguments", () => {
    const index = indexOf([
      entry("new", { summary: "Create a migration", arguments: [{ name: "name" }] }),
      entry("up", { summary: "Apply a new app migration, new app", description: "new app users" }),
      entry("cp", { summary: "Copy", arguments: [{ name: "src" }, { name: "dst" }] }),
    ]);
    const kindOf = (query: string) => {
      const { matches, matchKind } = searchIndex(index, query, { limit: 10 });
      return [matches[0]?.entry.path.join(" "), matchKind];
    };

    it.each([
      ["new my-app", "new"],
      ["supabase new add_users --debug", "new"],
      ["new 2026", "new"],
      // No command mentions "billing", so it can only be a name.
      ["new billing", "new"],
      ["cp a.txt app/b.txt", "cp"],
    ])("puts that command first: %s", (query, path) => {
      expect(kindOf(query)).toEqual([path, "command"]);
    });

    it.each(["new users", "new my-app my-other-app", "new for", "up my-app"])(
      "ranks a query whose other words are prose or too many: %s",
      (query) => {
        expect(kindOf(query)[1]).toBe("ranked");
      },
    );
  });

  describe("a query that spells a flag", () => {
    const index = indexOf([
      entry("bearer verify", { summary: "Verify a jwt, verify jwt", description: "jwt verify" }),
      entry("deploy", {
        summary: "Ship code",
        flags: [
          { name: "alpha", description: "Ship code fast" },
          { name: "beta", description: "Ship code" },
          { name: "no-verify-jwt", description: "Ship code" },
          { name: "to", description: "End" },
        ],
      }),
      entry("serve", { summary: "Run code", flags: [{ name: "beta", description: "Run code" }] }),
      entry("diff", { summary: "Compare", flags: [{ name: "output", description: "File" }] }),
      entry("projects list", { summary: "List projects" }),
    ]);
    const search = (query: string) => {
      const { matches, confident } = searchIndex(index, query, { limit: 10 });
      return {
        path: matches[0]?.entry.path.join(" "),
        flags: matches[0]?.flags.map(({ flag }) => flag.name),
        confident,
      };
    };

    it("ranks a command that has the flag first, and is confident when it is the only one", () => {
      expect(search("--no-verify-jwt")).toMatchObject({ path: "deploy", confident: true });
      expect(search("--beta")).toMatchObject({ confident: false });
      expect(search("--beta --no-verify-jwt")).toMatchObject({ path: "deploy", confident: true });
      expect(search("--beta --missing")).toMatchObject({ confident: false });
    });

    it("finds the command of a flag that is only a stopword", () => {
      expect(search("--to")).toEqual({ path: "deploy", flags: ["to"], confident: true });
    });

    it("shows every spelled flag first, in the order of the query", () => {
      expect(search("deploy ship code --no-verify-jwt --to 3 --beta").flags).toEqual([
        "no-verify-jwt",
        "to",
        "beta",
      ]);
      expect(search("deploy ship code fast --to 3").flags).toEqual(["to", "alpha"]);
    });

    it("does not rank a command first for a flag that most commands take", () => {
      expect(search("list projects --output json").path).toBe("projects list");
      expect(search("--output").confident).toBe(false);
      expect(search("diff --output json")).toMatchObject({ path: "diff", flags: ["output"] });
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

    it("finds every command that takes arguments first when the query gives them", () => {
      const taking = runnable.filter(({ entry: { arguments: args } }) => (args ?? []).length > 0);
      const missed = taking.flatMap(({ key, entry: { arguments: args } }) => {
        const query = [key, ...(args ?? []).map(() => "my-app")].join(" ");
        const { matches, confident } = searchIndex(index, query, { limit: 1 });
        return confident && matches[0]?.entry.path.join(" ") === key ? [] : [query];
      });

      expect(taking.length).toBeGreaterThan(30);
      expect(missed).toEqual([]);
    });

    it("shows a flag first on the command a query types before it", () => {
      const missed = runnable.flatMap(({ key, entry: { flags } }) =>
        (flags ?? []).flatMap(({ name }) => {
          const [match] = searchIndex(index, `${key} --${name}`, { limit: 1 }).matches;
          return match?.entry.path.join(" ") === key && match.flags[0]?.flag.name === name
            ? []
            : [`${key} --${name}`];
        }),
      );

      expect(missed).toEqual([]);
    });

    it("finds a command that has the flag for a query of one flag", () => {
      const names = new Set(index.flagEntries.map(({ flag }) => flag.name));
      const missed = [...names].flatMap((name) => {
        if (SHARED_FLAG_NAMES.has(name)) return [];
        const [match] = searchIndex(index, `--${name}`, { limit: 1 }).matches;
        return match?.flags[0]?.flag.name === name ? [] : [name];
      });

      expect(names.size).toBeGreaterThan(100);
      expect(missed).toEqual([]);
    });
  });
});
