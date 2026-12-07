import { describe, expect, it } from "@effect/vitest";
import { Runtime } from "effect";
import { vi } from "vitest";

import { armForm } from "../arm-form.ts";
import currentTable from "../arm-form.table.json" with { type: "json" };
import { SparkUnavailableError, SparkWrongSurfaceError } from "../errors.ts";
import {
  SPARK_POINTER_MARKER,
  SPARK_REFUSAL_EXIT_CODE,
  SPARK_UNAVAILABLE_MARKER,
  SPARK_WRONG_SURFACE_EXIT_CODE,
  sparkAddFlagPointer,
  sparkUnavailableFlag,
} from "../markers.ts";
import {
  SPARK_COMMANDS,
  SPARK_ENGINE_AGNOSTIC,
  SPARK_ENGINE_SPECIFIC,
  commandSet,
} from "../spark-commands.ts";
import type { InterceptResult, Invocation } from "../strategy.ts";
import { flagStrategy } from "./flag.ts";

// `sparkRefusal` lists the forms of the build's own surface; this is the flag build.
vi.mock("../surface.ts", () => ({ SPARK_SURFACE: "flag" }));

const spark = { spark: true };
const postgres = { spark: false };

const invoke = (command: string, extra: Partial<Invocation> = {}): Invocation => {
  const path = command.split(" ");
  return {
    argv: path,
    path,
    set: commandSet(path),
    namespaced: false,
    sparkFlag: false,
    flags: [],
    help: false,
    ...extra,
  };
};

const text = (result: InterceptResult) => {
  if (result.kind === "refuse") return result.text;
  if (result.kind === "redirect") return result.message;
  return "";
};

describe("flagStrategy", () => {
  it("serves the flag row of the arm-form table", () => {
    for (const { command } of SPARK_COMMANDS) {
      const flags = SPARK_ENGINE_AGNOSTIC.some((name) => name === command) ? [] : ["--spark"];
      expect(currentTable.arms.flag[command as keyof typeof currentTable.arms.flag]).toEqual({
        form: ["supabase", ...command.split(" "), ...flags].join(" "),
        accepted: [{ form: expect.any(String), path: command.split(" "), flags }],
      });
    }
  });

  it("points an engine-specific command without --spark at its table form", () => {
    for (const command of SPARK_ENGINE_SPECIFIC) {
      const result = flagStrategy.intercept(invoke(command), spark);
      expect(result).toEqual({
        kind: "redirect",
        message: sparkAddFlagPointer(armForm("flag", command).form),
      });
      expect(text(result).startsWith(SPARK_POINTER_MARKER)).toBe(true);
    }
    const pointer = text(flagStrategy.intercept(invoke("db query"), spark));
    expect(pointer).toContain("supabase db query --spark");
    expect(new SparkWrongSurfaceError({ message: pointer })[Runtime.errorExitCode]).toBe(
      SPARK_WRONG_SURFACE_EXIT_CODE,
    );
  });

  it("runs an engine-specific command with --spark and its supported flags", () => {
    expect(
      flagStrategy.intercept(
        invoke("db query", { sparkFlag: true, flags: ["file", "linked", "read-only"] }),
        spark,
      ),
    ).toEqual({ kind: "proceed" });
  });

  it("refuses with exit 78 a command Spark does not support, with or without --spark", () => {
    for (const sparkFlag of [false, true]) {
      const result = flagStrategy.intercept(invoke("test db", { sparkFlag }), spark);
      expect(result.kind).toBe("refuse");
      const refusal = text(result);
      expect(refusal.startsWith('"supabase test db" ')).toBe(true);
      expect(refusal).toContain(SPARK_UNAVAILABLE_MARKER);
      expect(refusal).toContain("supabase db query --spark");
      expect(refusal).toContain("supabase link");
      expect(new SparkUnavailableError({ message: refusal })[Runtime.errorExitCode]).toBe(
        SPARK_REFUSAL_EXIT_CODE,
      );
    }
  });

  it("refuses each flag Spark does not support when passed with --spark", () => {
    expect(
      flagStrategy.intercept(
        invoke("db push", { sparkFlag: true, flags: ["linked", "include-all", "dry-run"] }),
        spark,
      ),
    ).toEqual({
      kind: "refuse",
      text: [sparkUnavailableFlag("include-all"), sparkUnavailableFlag("dry-run")].join("\n"),
    });
    expect(sparkUnavailableFlag("include-all")).toBe(
      '"--include-all" is not available on Spark projects.',
    );
  });

  it("leaves engine-agnostic commands, help and group names alone on a Spark project", () => {
    expect(flagStrategy.intercept(invoke("link"), spark).kind).toBe("proceed");
    expect(flagStrategy.intercept(invoke("projects list"), spark).kind).toBe("proceed");
    expect(flagStrategy.intercept(invoke("db query", { help: true }), spark).kind).toBe("proceed");
    expect(flagStrategy.intercept(invoke("db"), spark).kind).toBe("proceed");
    expect(
      flagStrategy.intercept({ ...invoke("db query"), path: [], set: undefined }, spark),
    ).toEqual({ kind: "proceed" });
  });

  it("changes nothing on a Postgres project", () => {
    for (const command of ["db query", "test db", "init"]) {
      expect(flagStrategy.intercept(invoke(command), postgres)).toEqual({ kind: "proceed" });
    }
    expect(flagStrategy.helpSections(["db", "query"], postgres)).toEqual([]);
  });

  it("shows the flags Spark supports in the help of a Spark command", () => {
    expect(flagStrategy.helpSections(["db", "reset"], spark)).toEqual([
      { title: "FLAGS SPARK SUPPORTS", lines: ["none"] },
    ]);
    const [section] = flagStrategy.helpSections(["db", "query"], spark);
    expect(section?.lines).toEqual([
      "--file",
      "--read-only",
      "--linked",
      "--local",
      "--project-ref",
      "--remote",
    ]);
    expect(flagStrategy.helpSections(["db"], spark)).toEqual([]);
    expect(flagStrategy.helpSections(["projects", "list"], spark)).toEqual([]);
  });

  it("names no other arm's form in anything a Spark project can read", () => {
    const strings = [
      ...SPARK_COMMANDS.flatMap(({ command }) => [
        text(flagStrategy.intercept(invoke(command), spark)),
        text(flagStrategy.intercept(invoke(command, { sparkFlag: true, flags: ["bogus"] }), spark)),
        ...flagStrategy
          .helpSections(command.split(" "), spark)
          .flatMap(({ title, lines }) => [title, ...lines]),
      ]),
      text(flagStrategy.intercept(invoke("test db"), spark)),
      text(flagStrategy.intercept(invoke("db dump", { sparkFlag: true }), spark)),
      text(flagStrategy.intercept(invoke("db query", { namespaced: true }), spark)),
      text(flagStrategy.intercept(invoke("stack logs", { namespaced: true }), spark)),
    ];
    expect(strings.filter((line) => line !== "").length).toBeGreaterThan(40);
    // Only `--spark` may carry the word, and nothing may name the engine option or a subtree.
    for (const line of strings) expect(line).not.toMatch(/(?<!-)\bspark\b|--engine|\bproxy\b/u);
  });
});
