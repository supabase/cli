import { describe, expect, it } from "@effect/vitest";
import { searchFlags } from "./flags.ts";
import { searchIndex } from "./engine.ts";
import { entry, indexOf, termsOf } from "./engine.test-helper.ts";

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

    const [first] = searchFlags(index, termsOf(index, query));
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
    expect(flagsFor("logs severity")).toEqual([["level", undefined]]);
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

  it.each([
    // "size" is a word of the command's own hints, so the prose rules would not read it as naming the flag.
    ["branches create --size large", "branches create", ["size", "large"]],
    // "log" is a word of the command's name, so the prose rules would not read it as a choice.
    ["logs --level log", "logs", ["level", "log"]],
    // The digit segment of the value is not a query term.
    ["branches create --region eu-west-1", "branches create", ["region", "eu-west-1"]],
    // "run" is a stopword.
    ["functions serve --inspect-mode=run", "functions serve", ["inspect-mode", "run"]],
  ])("gives a flag the choice spelled right after it: %s", (query, path, flag) => {
    const index = indexOf([
      entry("branches create", {
        summary: "Create a preview branch",
        hints: { intents: ["pick the region and size of a branch"], keywords: [] },
        flags: [
          { name: "size", description: "Compute size", choices: ["micro", "large"] },
          { name: "region", description: "Where to deploy", choices: ["eu-west-1", "eu-west-2"] },
        ],
      }),
      entry("functions serve", {
        summary: "Serve Functions locally",
        flags: [{ name: "inspect-mode", description: "Inspector", choices: ["run", "brk"] }],
      }),
      entry("logs", {
        summary: "Read the logs",
        flags: [{ name: "level", description: "Lowest level", choices: ["error", "log"] }],
      }),
    ]);

    const match = searchIndex(index, query, { limit: 10 }).matches.find(
      ({ entry: shown }) => shown.path.join(" ") === path,
    );

    expect(match?.flags.map(({ flag: shown, value }) => [shown.name, value])).toEqual([flag]);
  });

  it.each([
    // "skip the last n" puts last among what `--last` turns off.
    ["db reset --last 1", "db reset", ["last"]],
    // The `no` of `--no-verify-jwt` does not negate import map.
    [
      "functions deploy --no-verify-jwt --import-map deno.json",
      "functions deploy",
      ["no-verify-jwt", "import-map"],
    ],
    // "debug" is a choice of `--level`, but the query spells out the flag.
    ["logs --level=error, not debug", "logs", ["level"]],
  ])("keeps a flag the query spells out, whatever the prose says: %s", (query, path, names) => {
    const index = indexOf([
      entry("db reset", {
        summary: "Reset the database",
        flags: [{ name: "last", description: "Reset and skip the last n local migrations." }],
      }),
      entry("functions deploy", {
        summary: "Deploy a Function",
        flags: [
          { name: "no-verify-jwt", description: "Disable JWT verification for the Function." },
          { name: "import-map", description: "Path to import map file." },
        ],
      }),
      entry("logs", {
        summary: "Read the logs",
        flags: [{ name: "level", description: "Lowest level", choices: ["error", "debug"] }],
      }),
    ]);

    const match = searchIndex(index, query, { limit: 10 }).matches.find(
      ({ entry: shown }) => shown.path.join(" ") === path,
    );

    expect(match?.flags.map(({ flag }) => flag.name)).toEqual(names);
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

    it("shows the off switch and leaves out its positive form to a query that negates", () => {
      const query = "sync schema without applying";

      const [first] = searchFlags(sync, termsOf(sync, query));

      expect(first?.flag.name).toBe("apply");
      expect(flagNames(sync, query)).toEqual(["no-apply"]);
      expect(flagNames(sync, "sync schema and apply")).toEqual(["apply"]);
    });

    it.each([
      ["dump the database without data", ["schema"]],
      ["dump schema only not data", ["schema"]],
      ["dump only data", ["data-only", "schema"]],
    ])("leaves out a flag whose name the query turns off: %s", (query, names) => {
      const dump = indexOf([
        entry("db dump", {
          summary: "Dump data or schema from the database",
          flags: [
            { name: "data-only", description: "Dumps only data records." },
            { name: "schema", description: "Schemas to include in the dump." },
          ],
        }),
      ]);

      expect(flagNames(dump, query)).toEqual(names);
    });

    it("suggests a flag whose description turns off what the query turns off", () => {
      const push = indexOf([
        entry("db push", {
          summary: "Push local migrations",
          flags: [
            { name: "dry-run", description: "Print the migrations, but don't apply them." },
            { name: "include-all", description: "Include all migrations." },
          ],
        }),
      ]);

      expect(flagNames(push, "push migrations without applying them")?.[0]).toBe("dry-run");
      expect(flagNames(push, "push and apply migrations")).toEqual(["include-all"]);
    });

    const deployWithImportMap = indexOf([
      entry("functions deploy", {
        summary: "Deploy a Function",
        flags: [
          { name: "no-verify-jwt", description: "Disable JWT verification for the Function." },
          { name: "import-map", description: "Path to import map file." },
          { name: "use-api", description: "Use the Management API to bundle functions." },
        ],
      }),
    ]);

    it.each([
      ["deploy function with jwt verification and no import map", ["use-api"]],
      ["deploy function with jwt verification but skip the import map", ["use-api"]],
      [
        "deploy function without jwt verification, with an import map",
        ["no-verify-jwt", "import-map"],
      ],
    ])("reads a negating word only in its own clause: %s", (query, names) => {
      expect(flagNames(deployWithImportMap, query)).toEqual(names);
    });

    const stop = indexOf([
      entry("stop", {
        summary: "Stop the local stack",
        impact: { default: "write", when: [{ flag: "no-backup", impact: "destructive" }] },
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

    it.each(["push migrations without seed without roles", "push migrations no seed no roles"])(
      "reads each of several exclusions in one clause: %s",
      (query) => {
        const push = indexOf([
          entry("db push", {
            summary: "Push local migrations",
            flags: [
              { name: "include-seed", description: "Include seed data." },
              { name: "include-roles", description: "Include custom roles." },
              { name: "include-all", description: "Include all migrations." },
            ],
          }),
        ]);

        expect(flagNames(push, query)).toEqual(["include-all"]);
      },
    );

    it("keeps a flag when as many negated words agree with it as contradict it", () => {
      const deploy = indexOf([
        entry("functions deploy", {
          summary: "Deploy a Function",
          flags: [
            { name: "use-api", description: "Bundle functions server-side without using Docker." },
          ],
        }),
      ]);

      // "bundling" is what it does and "docker" is what it turns off.
      expect(flagNames(deploy, "deploy without bundling in docker")).toEqual(["use-api"]);
    });

    it.each([
      ["stop without a backup", ["no-backup"]],
      // "not" negates "skip", so the backup stays on.
      ["stop, do not skip the backup", []],
      ["stop, don't skip the backup", []],
      // The query turns off what `--no-backup` does.
      ["stop without deleting data, keep the backup", []],
      // "backups" is what it turns off, but "deleting" and "data" are what it does.
      ["stop without deleting data or backups", []],
    ])("reads what the query turns off against what the off switch does: %s", (query, names) => {
      expect(flagNames(stop, query)).toEqual(names);
    });

    it.each([
      ["turn on ssl enforcement", ["enable-db-ssl-enforcement"]],
      ["turn off ssl enforcement", ["disable-db-ssl-enforcement"]],
      // "not" cancels "disable", so the query asks to keep enforcement on.
      ["do not disable ssl enforcement", ["enable-db-ssl-enforcement"]],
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
