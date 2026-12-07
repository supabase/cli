import { describe, expect, it } from "@effect/vitest";
import { Command } from "effect/cli";
import { vi } from "vitest";

import { acceptedForms, armForm, ARMS } from "../arm-form.ts";
import {
  SPARK_POINTER_MARKER,
  SPARK_REFUSAL_EXIT_CODE,
  SPARK_UNAVAILABLE_MARKER,
  sparkUnavailableCommand,
} from "../markers.ts";
import { SPARK_COMMANDS } from "../spark-commands.ts";
import type { Invocation, ProjectInfo, SurfaceCommand, SurfaceTree } from "../strategy.ts";
import { inplaceStrategy } from "./inplace.ts";

vi.mock("../surface.ts", () => ({ SPARK_SURFACE: "inplace" }));

const spark: ProjectInfo = { spark: true };
const postgres: ProjectInfo = { spark: false };

const invocation = (path: ReadonlyArray<string>, set: Invocation["set"]): Invocation => ({
  argv: path,
  path,
  set,
  namespaced: false,
  sparkFlag: false,
  flags: [],
  help: false,
});

const leaf = (name: string, description: string) =>
  Command.make(name).pipe(Command.withShortDescription(description));

/** A tree shaped like the CLI's: Postgres commands, their Spark versions, and the two `init` variants. */
const tree = (): SurfaceTree<never> => {
  const decorated = (project: ProjectInfo, command: SurfaceCommand<never>, path: string[]) =>
    inplaceStrategy.decorateCommand(
      command,
      { path, set: path[0] === "backups" ? "unavailable" : "engine-specific", tree: "postgres" },
      project,
    );
  return {
    postgres: [
      decorated(spark, leaf("backups", "Manage backups"), ["backups"]),
      leaf("init", "Postgres init"),
      leaf("start", "Postgres start"),
    ],
    spark: [leaf("start", "Spark start"), leaf("migration", "Spark migrations")],
    init: {
      engineFlag: leaf("init", "init with --engine"),
      sparkFlag: leaf("init", "init --spark"),
    },
  };
};

const described = (commands: ReadonlyArray<SurfaceCommand<never>>) =>
  commands.map((command) => `${command.name}: ${command.shortDescription ?? ""}`);

describe("inplace surface", () => {
  it("spells the pinned commands as the arm-form table does", () => {
    expect(
      ["start", "status", "db query", "init", "link"].map((command) =>
        acceptedForms("inplace", command).map(({ form }) => form),
      ),
    ).toEqual([
      ["supabase start"],
      ["supabase status"],
      ["supabase db query"],
      ["supabase init --engine spark"],
      ["supabase link"],
    ]);
  });

  it("refuses `test db` on a Spark project with exit 78 and lists the supported commands", () => {
    const result = inplaceStrategy.intercept(invocation(["test", "db"], "unavailable"), spark);

    expect(result).toEqual({
      kind: "refuse",
      text: sparkUnavailableCommand(
        "supabase test db",
        SPARK_COMMANDS.map((entry) => armForm("inplace", entry.command).form),
      ),
    });
    expect(result.kind === "refuse" && result.text).toContain("supabase init --engine spark");
    expect(SPARK_REFUSAL_EXIT_CODE).toBe(78);
  });

  it("lets supported commands and any Postgres project through, with no wrong-surface result", () => {
    expect(
      inplaceStrategy.intercept(invocation(["db", "query"], "engine-specific"), spark),
    ).toEqual({ kind: "proceed" });
    expect(inplaceStrategy.intercept(invocation(["link"], "engine-agnostic"), spark)).toEqual({
      kind: "proceed",
    });
    expect(inplaceStrategy.intercept(invocation(["test", "db"], "unavailable"), postgres)).toEqual({
      kind: "proceed",
    });
  });

  it("mounts the Spark versions in the Postgres order on a Spark project and marks the refused ones", () => {
    expect(described(inplaceStrategy.mountTree(tree(), spark))).toEqual([
      `backups: Manage backups (${SPARK_UNAVAILABLE_MARKER.replace(/\.$/u, "")})`,
      "init: Postgres init",
      "start: Spark start",
      "migration: Spark migrations",
    ]);
  });

  it("mounts `init --engine` in place of `init` on a Postgres project", () => {
    expect(described(inplaceStrategy.mountTree(tree(), postgres))).toContain(
      "init: init with --engine",
    );
  });

  it("names no command in another arm's form anywhere a Spark project can read", () => {
    const own = SPARK_COMMANDS.map((entry) => armForm("inplace", entry.command).form);
    const others = ARMS.flatMap((arm) =>
      SPARK_COMMANDS.map((entry) => armForm(arm, entry.command).form),
    ).filter((form) => !own.includes(form));
    const texts = [
      ...[
        ["test", "db"],
        ["backups", "list"],
        ["functions", "deploy"],
      ].flatMap((path) => {
        const result = inplaceStrategy.intercept(invocation(path, "unavailable"), spark);
        return result.kind === "refuse" ? [result.text] : [];
      }),
      ...described(inplaceStrategy.mountTree(tree(), spark)),
      ...[[], ["db"], ["init"], ["test", "db"]].flatMap((path) =>
        inplaceStrategy
          .helpSections(path, spark)
          .flatMap((section) => [section.title, ...section.lines]),
      ),
    ];
    const text = [...own]
      .sort((a, b) => b.length - a.length)
      .reduce((rest, form) => rest.replaceAll(form, ""), texts.join("\n"));

    expect(text).toContain(SPARK_UNAVAILABLE_MARKER);
    expect(text).not.toContain(SPARK_POINTER_MARKER);
    expect(others.filter((form) => text.includes(form))).toEqual([]);
  });
});
