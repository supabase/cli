import { describe, expect, it } from "@effect/vitest";
import { searchFlags } from "./flags.ts";
import { searchIndex } from "./engine.ts";
import { userTerms } from "./query.ts";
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

  it.each([
    ["dump native", undefined],
    ["dump with native strategy", "native"],
    ["dump native strategies", "native"],
  ])(
    "does not attach a common-word value unless the query names the flag's context: %s",
    (query, value) => {
      const index = indexOf([
        entry("db dump", {
          summary: "Dump the database",
          flags: [
            {
              name: "mode",
              description: "Strategy used to run the dump",
              choices: ["auto", "native", "manual"],
            },
          ],
        }),
      ]);

      const [match] = searchIndex(index, query, { limit: 10 }).matches;

      expect(match?.flags.map(({ flag, value: shownValue }) => [flag.name, shownValue])).toEqual([
        ["mode", value],
      ]);
    },
  );

  it("prefers the distinctive value when several flags match only by value", () => {
    const index = indexOf([
      entry("gen types", {
        summary: "Generate types from the database",
        flags: [
          {
            name: "access",
            description: "Visibility of the output",
            choices: ["public", "private"],
          },
          {
            name: "lang",
            description: "Language of the output",
            choices: ["ruby", "python"],
          },
        ],
      }),
    ]);
    const query = "python output public types";

    const [first] = searchFlags(index, userTerms(query, index.vocabulary));
    const [match] = searchIndex(index, query, { limit: 10 }).matches;

    expect(first?.flag.name).toBe("access");
    expect(match?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([["lang", "python"]]);
  });

  it("gives the value to the flag the query names, not to another flag with that choice", () => {
    const index = indexOf([
      entry("db lint", {
        summary: "Check the database for typing mistakes",
        flags: [
          {
            name: "fail-on",
            description: "Error level to exit with a non-zero status",
            choices: ["none", "warning", "error"],
          },
          {
            name: "level",
            description: "Error level to emit",
            choices: ["warning", "error"],
          },
        ],
      }),
    ]);

    for (const query of ["db lint --fail-on warning", "db lint fail on warning"]) {
      const [match] = searchIndex(index, query, { limit: 10 }).matches;

      expect(match?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([
        ["fail-on", "warning"],
      ]);
    }
  });

  it("does not read a word naming the command as a choice of the flag the query names", () => {
    const index = indexOf([
      entry("logs", {
        summary: "Browse logs",
        flags: [
          {
            name: "level",
            description: "Severity filter",
            choices: ["error", "warn", "log"],
          },
        ],
      }),
    ]);
    const flagsFor = (query: string) =>
      searchIndex(index, query, { limit: 10 }).matches[0]?.flags.map(({ flag, value }) => [
        flag.name,
        value,
      ]);

    expect(flagsFor("filter logs by level")).toEqual([["level", undefined]]);
    expect(flagsFor("logs --level error")).toEqual([["level", "error"]]);
  });

  it("resolves a value from the text of the query that is read, not the text after it", () => {
    const index = indexOf([
      entry("race start", {
        summary: "Start a race",
        flags: [
          { name: "speed", description: "Pick a track", choices: ["fast lane", "slow lane"] },
        ],
      }),
    ]);
    const padding = "zzzz ".repeat(100);

    const [spelled] = searchIndex(index, "race track lane fast lane", { limit: 10 }).matches;
    const [cutOff] = searchIndex(index, `race track lane ${padding}fast lane`, {
      limit: 10,
    }).matches;

    expect(spelled?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([
      ["speed", "fast lane"],
    ]);
    expect(cutOff?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([
      ["speed", undefined],
    ]);
  });

  it("breaks a tie between values only on a value spelled out as whole words", () => {
    const index = indexOf([
      entry("race start", {
        summary: "Start a race",
        flags: [
          { name: "speed", description: "Pick a track", choices: ["fast lane", "slow lane"] },
        ],
      }),
    ]);

    const [partial] = searchIndex(index, "race track breakfast lane", { limit: 10 }).matches;

    expect(partial?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([
      ["speed", undefined],
    ]);
  });

  it("breaks a tie between values only on words among the 32 terms that are read", () => {
    const index = indexOf([
      entry("race start", {
        summary: "Start a race",
        flags: [
          { name: "speed", description: "Pick a track", choices: ["fast lane", "slow lane"] },
        ],
      }),
    ]);
    const padding = "zzzz ".repeat(29);

    const [late] = searchIndex(index, `race track lane ${padding}fast lane`, { limit: 10 }).matches;

    expect(late?.flags.map(({ flag, value }) => [flag.name, value])).toEqual([
      ["speed", undefined],
    ]);
  });

  describe("off switches", () => {
    const flagNames = (index: ReturnType<typeof indexOf>, query: string) =>
      searchIndex(index, query, { limit: 10 }).matches[0]?.flags.map(({ flag }) => flag.name);

    const deploy = indexOf([
      entry("functions deploy", {
        summary: "Deploy a Function",
        flags: [
          { name: "no-verify-jwt", description: "Disable JWT verification for the Function." },
          { name: "use-api", description: "Use the Management API to bundle functions." },
        ],
      }),
    ]);

    it.each([
      // Every word `--no-verify-jwt` matched (jwt, verification, function) is one it turns off.
      ["deploy function with jwt verification", ["use-api"]],
      ["deploy function without jwt verification", ["no-verify-jwt", "use-api"]],
    ])("suggests the off switch only to a query that negates: %s", (query, names) => {
      expect(flagNames(deploy, query)).toEqual(names);
    });

    const sync = indexOf([
      entry("db schema declarative sync", {
        summary: "Sync the declarative schema",
        flags: [
          { name: "apply", description: "Apply the migration to the local database." },
          { name: "no-apply", description: "Write the migration file only." },
        ],
      }),
    ]);

    it("shows the off switch before its positive form to a query that negates", () => {
      const query = "sync schema without applying";

      const [first] = searchFlags(sync, userTerms(query, sync.vocabulary));

      expect(first?.flag.name).toBe("apply");
      expect(flagNames(sync, query)).toEqual(["no-apply", "apply"]);
      expect(flagNames(sync, "sync schema and apply")).toEqual(["apply"]);
    });

    const stop = indexOf([
      entry("stop", {
        summary: "Stop the local stack",
        flags: [{ name: "no-backup", description: "Deletes all data volumes after stopping." }],
      }),
    ]);

    it.each([
      // "delete" and "data" say what `--no-backup` does; neither is a word it turns off.
      ["stop and delete the data", ["no-backup"]],
      // "backup" is the word it turns off and "stop" is the command's own.
      ["stop with a backup", []],
    ])("keeps an off switch matched on what it does: %s", (query, names) => {
      expect(flagNames(stop, query)).toEqual(names);
    });

    it.each([
      ["turn on ssl enforcement", ["enable-db-ssl-enforcement"]],
      ["turn off ssl enforcement", ["disable-db-ssl-enforcement", "enable-db-ssl-enforcement"]],
    ])("reads a disable- or skip- flag as an off switch too: %s", (query, names) => {
      const index = indexOf([
        entry("ssl-enforcement update", {
          summary: "Update SSL settings",
          flags: [
            { name: "enable-db-ssl-enforcement", description: "Enforce SSL on connections." },
            { name: "disable-db-ssl-enforcement", description: "Stop enforcing SSL." },
          ],
        }),
      ]);

      expect(flagNames(index, query)).toEqual(names);
    });
  });
});
