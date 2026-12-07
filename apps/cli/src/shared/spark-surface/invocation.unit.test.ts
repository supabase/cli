import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Runtime } from "effect";

import { postgresRoot } from "../../cli/root.ts";
import { dispatchSurface } from "./dispatch.ts";
import { resolveInvocation } from "./invocation.ts";
import {
  SPARK_POINTER_MARKER,
  SPARK_REFUSAL_EXIT_CODE,
  SPARK_WRONG_SURFACE_EXIT_CODE,
  sparkUnavailableFlag,
} from "./markers.ts";
import { flagStrategy } from "./surfaces/flag.ts";

const resolve = (argv: ReadonlyArray<string>) => resolveInvocation(postgresRoot, argv);

const flagFailure = (argv: ReadonlyArray<string>) =>
  Effect.flip(dispatchSurface(flagStrategy, postgresRoot, argv, { spark: true }).beforeParse);

describe("resolveInvocation", () => {
  it("names the command under the spark namespace with its own flags only", () => {
    expect(
      resolve(["--debug", "spark", "db", "push", "--include-all", "-o", "json", "--spark"]),
    ).toMatchObject({
      path: ["db", "push"],
      set: "engine-specific",
      namespaced: true,
      commandIndex: 2,
      sparkFlag: true,
      flags: ["include-all"],
      help: false,
    });
  });

  it("finds the command after global flag values that equal command names", () => {
    expect(resolve(["--workdir", "start", "start"])).toMatchObject({
      path: ["start"],
      commandIndex: 2,
    });
    expect(resolve(["--workdir", "spark", "spark", "start"])).toMatchObject({
      path: ["start"],
      namespaced: true,
      commandIndex: 3,
    });
    expect(resolve(["--debug", "false", "-o", "env", "status"])).toMatchObject({
      path: ["status"],
      commandIndex: 4,
    });
  });

  it.each([
    [["--spark"], true],
    [["--spark=true"], true],
    [["--spark", "yes"], true],
    [["--spark=false"], false],
    [["--spark", "false"], false],
    [["--no-spark"], false],
    [["--spark", "--spark=0"], false],
    [["--", "--spark"], false],
  ])("reads %j as --spark %s", (flags, expected) => {
    expect(resolve(["db", "query", ...flags]).sparkFlag).toBe(expected);
  });

  it("reads a negated flag as the flag it negates", () => {
    expect(resolve(["db", "push", "--no-include-all"]).flags).toEqual(["include-all"]);
  });

  it("reads a short flag's =value as its value and every letter before it as a flag", () => {
    expect(resolve(["db", "query", "-f=hotfix.sql"])).toMatchObject({
      flags: ["file"],
      help: false,
    });
    expect(resolve(["db", "query", "-hf=hotfix.sql"])).toMatchObject({
      flags: ["file"],
      help: true,
    });
    expect(resolve(["db", "query", "-f", "-h"])).toMatchObject({ flags: ["file"], help: true });
  });
});

describe("the flag surface on a Spark project", () => {
  it.effect("points at the --spark form when --spark is set to false", () =>
    Effect.gen(function* () {
      for (const flags of [["--spark=false"], ["--spark", "false"], ["--no-spark"]]) {
        const error = yield* flagFailure(["db", "query", ...flags, "select 1"]);
        expect(error.message.startsWith(SPARK_POINTER_MARKER)).toBe(true);
        expect(Runtime.getErrorExitCode(error)).toBe(SPARK_WRONG_SURFACE_EXIT_CODE);
      }
    }),
  );

  it.effect("refuses a negated flag Spark does not support with exit 78", () =>
    Effect.gen(function* () {
      const error = yield* flagFailure(["db", "push", "--spark", "--no-include-all"]);
      expect(error.message).toBe(sparkUnavailableFlag("include-all"));
      expect(Runtime.getErrorExitCode(error)).toBe(SPARK_REFUSAL_EXIT_CODE);
    }),
  );

  it.effect("points at the --spark form when a short flag's value holds an h", () =>
    Effect.gen(function* () {
      const error = yield* flagFailure(["db", "query", "-f=hotfix.sql"]);
      expect(error.message.startsWith(SPARK_POINTER_MARKER)).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            dispatchSurface(flagStrategy, postgresRoot, ["db", "query", "--spark", "-f=x.sql"], {
              spark: true,
            }).beforeParse,
          ),
        ),
      ).toBe(true);
    }),
  );
});
