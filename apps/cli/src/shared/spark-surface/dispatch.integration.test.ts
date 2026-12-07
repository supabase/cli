import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";

import { postgresRoot } from "../../cli/root.ts";
import { exitCodeForFailure } from "../cli/run.ts";
import { dispatchSurface } from "./dispatch.ts";
import { resolveInvocation } from "./invocation.ts";
import { SPARK_REFUSAL_EXIT_CODE, SPARK_UNAVAILABLE_MARKER } from "./markers.ts";
import { offStrategy } from "./off.ts";

const dispatchOff = (argv: ReadonlyArray<string>, spark: boolean) =>
  Effect.exit(dispatchSurface(offStrategy, postgresRoot, argv, { spark }).beforeParse);

describe("dispatchSurface with the off strategy", () => {
  it.effect("refuses a command Spark does not support with exit 78, before parsing", () =>
    Effect.gen(function* () {
      const exit = yield* dispatchOff(["test", "db", "--linked"], true);

      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      expect(exitCodeForFailure(exit.cause)).toBe(SPARK_REFUSAL_EXIT_CODE);
      expect(Cause.pretty(exit.cause)).toContain(`"supabase test db" ${SPARK_UNAVAILABLE_MARKER}`);
    }),
  );

  it.effect("lets a Spark project run a command Spark supports", () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* dispatchOff(["db", "query", "select 1"], true))).toBe(true);
    }),
  );

  it.effect("lets a Postgres project run every command", () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* dispatchOff(["test", "db"], false))).toBe(true);
    }),
  );
});

describe("resolveInvocation", () => {
  it("names the command under the spark namespace with its own flags only", () => {
    expect(
      resolveInvocation(postgresRoot, [
        "--debug",
        "spark",
        "db",
        "push",
        "--include-all",
        "-o",
        "json",
        "--spark",
      ]),
    ).toMatchObject({
      path: ["db", "push"],
      set: "engine-specific",
      namespaced: true,
      sparkFlag: true,
      flags: ["include-all"],
      help: false,
    });
  });
});
