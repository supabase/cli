import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { Command } from "effect/cli";

import { sparkTreeCommands } from "../../cli/root.ts";
import { commandFlagsFor } from "../cli/subcommand-flag-suggestions.ts";
import { acceptedForms, armForm, ARMS, type ArmId, sparkRefusal } from "./arm-form.ts";
import { currentArmFormTable } from "./export-arm-form-table.ts";
import { commandSet, SPARK_COMMANDS, sparkUnsupportedFlags } from "./spark-commands.ts";

describe("armForm", () => {
  it.each<[ArmId, ReadonlyArray<string>]>([
    [
      "postgres",
      ["supabase start", "supabase status", "supabase db query", "supabase init", "supabase link"],
    ],
    [
      "inplace",
      [
        "supabase start",
        "supabase status",
        "supabase db query",
        "supabase init --engine spark",
        "supabase link",
      ],
    ],
    [
      "ns-full",
      [
        "supabase spark start",
        "supabase spark status",
        "supabase spark db query",
        "supabase spark init",
        "supabase spark link",
      ],
    ],
    [
      "ns-partial",
      [
        "supabase spark start",
        "supabase spark status",
        "supabase spark db query",
        "supabase spark init",
        "supabase link",
      ],
    ],
    [
      "ns-proxy",
      [
        "supabase spark start",
        "supabase spark status",
        "supabase spark db query",
        "supabase spark init",
        "supabase spark link",
      ],
    ],
    [
      "flag",
      [
        "supabase start --spark",
        "supabase status --spark",
        "supabase db query --spark",
        "supabase init --spark",
        "supabase link",
      ],
    ],
  ])("spells the pinned commands of %s", (arm, forms) => {
    expect(
      ["start", "status", "db query", "init", "link"].map((command) => armForm(arm, command).form),
    ).toEqual(forms);
  });

  it("keeps the root form of an unavailable command in every arm", () => {
    expect(ARMS.map((arm) => armForm(arm, "test db").form)).toEqual(
      ARMS.map(() => "supabase test db"),
    );
  });

  it("accepts the proxied root form only in ns-proxy", () => {
    expect(acceptedForms("ns-proxy", "db push").map(({ form }) => form)).toEqual([
      "supabase spark db push",
      "supabase db push",
    ]);
    expect(acceptedForms("ns-full", "db push").map(({ form }) => form)).toEqual([
      "supabase spark db push",
    ]);
  });
});

describe("sparkRefusal", () => {
  it("lists the given arm's forms of the supported commands", () => {
    const refusal = sparkRefusal({ path: ["test", "db"], namespaced: false }, "inplace");

    expect(refusal).toContain('"supabase test db" is not available on Spark projects.');
    expect(refusal).toContain("supabase init --engine spark, supabase start,");
  });
});

describe("commandSet", () => {
  it.each([
    [["db", "query"], "engine-specific"],
    [["db"], "engine-specific"],
    [["projects", "list"], "engine-agnostic"],
    [["db", "dump"], "unavailable"],
    [["test", "db"], "unavailable"],
    [["stack", "logs"], "unavailable"],
  ])("puts %j in %s", (path, set) => {
    expect(commandSet(path)).toBe(set);
  });
});

describe("SPARK_COMMANDS", () => {
  it.each(SPARK_COMMANDS.filter((entry) => entry.sparkFlags !== "all"))(
    "lists the flags the Spark `$command` parses",
    ({ command, sparkFlags }) => {
      let commands: ReadonlyArray<Command.Command.Any> = sparkTreeCommands;
      let leaf: Command.Command.Any | undefined;
      for (const token of command.split(" ")) {
        leaf = commands.find((candidate) => candidate.name === token);
        commands = leaf?.subcommands.flatMap((group) => group.commands) ?? [];
      }
      expect(leaf).toBeDefined();
      if (leaf === undefined) return;
      expect(
        commandFlagsFor(leaf)
          .map(({ name }) => name)
          .toSorted(),
      ).toEqual([...sparkFlags].toSorted());
    },
  );
});

describe("sparkUnsupportedFlags", () => {
  it("lists the flags of a command Spark does not support", () => {
    expect(sparkUnsupportedFlags(["db", "push"], ["linked", "include-all"])).toEqual([
      "include-all",
    ]);
  });

  it("accepts every flag of a command whose Postgres implementation runs", () => {
    expect(sparkUnsupportedFlags(["projects", "create"], ["org-id"])).toEqual([]);
  });
});

describe("arm-form.table.json", () => {
  it.effect("is the export of the current command table", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const table = yield* path.fromFileUrl(new URL("arm-form.table.json", import.meta.url));
      const checkedIn = yield* fs.readFileString(table);
      expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(checkedIn)).toEqual(
        currentArmFormTable(),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );
});
