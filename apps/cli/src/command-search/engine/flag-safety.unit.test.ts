import { describe, expect, it } from "@effect/vitest";
import type { SearchIndex } from "./build-index.ts";
import { committedIndex } from "./committed-index.test-helper.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";
import { isDeleting, isNegating, stem, tokenize } from "./text.ts";

const flagNames = (index: SearchIndex, query: string) =>
  searchIndex(index, query, { limit: 10 }).matches[0]?.flags.map(({ flag }) => flag.name);

describe("command search flag safety", () => {
  const deploy = indexOf([
    entry("functions deploy", {
      summary: "Deploy a Function",
      impact: { default: "write", when: [{ flag: "prune", impact: "destructive" }] },
      flags: [
        { name: "no-verify-jwt", description: "Disable JWT verification for the Function." },
        { name: "prune", description: "Delete Functions that are not in the project." },
        { name: "use-api", description: "Use the Management API to bundle functions." },
      ],
    }),
  ]);

  it.each([
    // Every flag's description has "function", which only says which command is meant.
    ["deploy my function", ["use-api"]],
    ["deploy functions in the project", ["use-api"]],
    ["deploy my function without jwt verification", ["no-verify-jwt", "use-api"]],
    ["deploy functions and prune the rest", ["prune", "use-api"]],
    ["deploy functions and delete the others", ["prune", "use-api"]],
    ["deploy functions but never delete the others", ["use-api"]],
    ["deploy functions --prune", ["prune", "use-api"]],
  ])(
    "shows an off switch or a destructive flag only to a query that asks for it: %s",
    (query, names) => {
      expect(flagNames(deploy, query)).toEqual(names);
    },
  );

  it.each([
    ["dump the database to a file", ["file"]],
    ["dump the database with its path", []],
  ])(
    "lets a word of its name ask for a destructive flag, even one the command has: %s",
    (query, names) => {
      const dump = indexOf([
        entry("db dump", {
          summary: "Dump the database to a file",
          impact: { default: "read", when: [{ flag: "file", impact: "destructive" }] },
          flags: [{ name: "file", description: "File path to save the dump to." }],
        }),
      ]);

      expect(flagNames(dump, query)).toEqual(names);
    },
  );

  it("lets a longer form of its name ask for a destructive flag", () => {
    const copy = indexOf([
      entry("storage cp", {
        summary: "Copy objects",
        impact: { default: "write", when: [{ flag: "recursive", impact: "destructive" }] },
        flags: [{ name: "recursive", description: "Copy a directory." }],
      }),
    ]);

    expect(flagNames(copy, "copy a directory recursively")).toEqual(["recursive"]);
    expect(flagNames(copy, "copy a directory")).toEqual([]);
  });

  it.each([
    ["stop and wipe the volumes", ["no-backup"]],
    ["stop without a backup", ["no-backup"]],
    ["stop without wiping the volumes", []],
    ["stop without losing my data", []],
    ["stop and preserve data", []],
    // "backup" is what the flag turns off, so naming it does not ask for the flag.
    ["stop and leave the data backup volumes", []],
  ])(
    "shows a destructive off switch only to a query that deletes or turns it off: %s",
    (query, names) => {
      const stop = indexOf([
        entry("stop", {
          summary: "Stop the local stack",
          impact: { default: "write", when: [{ flag: "no-backup", impact: "destructive" }] },
          flags: [{ name: "no-backup", description: "Deletes all data volumes after stopping." }],
        }),
      ]);

      expect(flagNames(stop, query)).toEqual(names);
    },
  );

  describe.each(["legacy", "stack"] as const)("on the committed %s surface", (backend) => {
    const index = committedIndex(backend);
    const shownIds = (query: string) =>
      searchIndex(index, query, { limit: 10 }).matches.flatMap(({ entry: { path }, flags }) =>
        flags.map(({ flag }) => `${path.join(" ")} --${flag.name}`),
      );

    it("suggests no off switch or destructive flag for a command's summary unless it asks for one", () => {
      const asksFor = (summary: string, flag: string) =>
        tokenize(summary).some(
          (word) =>
            isDeleting(word) ||
            (tokenize(flag).map(stem).includes(stem(word)) && !isNegating(word)),
        );
      const unsafe = index.entries.flatMap(({ entry: { summary } }) =>
        searchIndex(index, summary, { limit: 10 }).matches.flatMap(({ entry: match, flags }) => {
          const destructive = (match.impact?.when ?? []).flatMap(({ flag, impact }) =>
            impact === "destructive" ? [flag] : [],
          );
          return flags
            .map(({ flag: { name } }) => name)
            .filter((name) => /^(?:no|skip|disable)-/.test(name) || destructive.includes(name))
            .filter((name) => !asksFor(summary, name))
            .map((name) => `${summary}: ${match.path.join(" ")} --${name}`);
        }),
      );

      expect(unsafe).toEqual([]);
    });

    it.each([
      ["deploy my function", "functions deploy --no-verify-jwt"],
      ["ship my function", "functions deploy --no-verify-jwt"],
      // "disable" says to turn something off, not that it is SSL enforcement.
      ["disable telemetry", "ssl-enforcement update --disable-db-ssl-enforcement"],
      ["new edge function", "functions deploy --no-verify-jwt"],
      ["deploy all functions but keep remote ones", "functions deploy --prune"],
      // "not locally" is in the description of `--prune`, so the query negates a word it negates.
      ["deploy functions without testing them locally", "functions deploy --prune"],
      ["stop without losing my data", "stop --no-backup"],
      ["stop without wiping my data", "stop --no-backup"],
      ["stop and preserve data", "stop --no-backup"],
      ["stop supabase but keep data", "stop --no-backup"],
      ["generate declarative schema from the database", "db schema declarative generate --reset"],
      [
        "generate declarative schema but keep existing files",
        "db schema declarative generate --overwrite",
      ],
      ["pull remote config into my project", "config pull --force"],
      ["pull remote config into my project", "pull --force"],
      ["unset a secret", "secrets unset --all"],
    ])("does not suggest for %s: %s", (query, id) => {
      expect(shownIds(query)).not.toContain(id);
    });

    it.each([
      ["dump the database to a file", "db dump --file"],
      ["prune remote functions on deploy", "functions deploy --prune"],
      ["pull the schema declaratively", "db pull --declarative"],
      ["copy a folder to storage recursively", "storage cp --recursive"],
      ["init and force overwrite", "init --force"],
      ["reset and generate declarative schema", "db schema declarative generate --reset"],
      ["generate declarative schema and overwrite", "db schema declarative generate --overwrite"],
      ["force pull remote config", "config pull --force"],
      ["delete every secret", "secrets unset --all"],
    ])("still suggests for %s: %s", (query, id) => {
      expect(shownIds(query)).toContain(id);
    });
  });

  // Only the legacy backend's `stop` can delete data.
  it.each(["stop and delete all data", "stop and wipe the volumes"])(
    "still suggests stop --no-backup on the committed surface for %s",
    (query) => {
      const stop = searchIndex(committedIndex("legacy"), query, { limit: 10 }).matches.find(
        ({ entry: { path } }) => path.join(" ") === "stop",
      );

      expect(stop?.flags.map(({ flag }) => flag.name)).toContain("no-backup");
    },
  );
});
