import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";

import { withConfigEnv } from "../../../tests/helpers/command-mocks.ts";
import {
  ExperimentalFeatureFlagError,
  readExperimentalShellOverrides,
  resolveExperimentalFeature,
} from "./experimental-feature.ts";

const resolveStack = (value: string) =>
  withConfigEnv(
    { SUPABASE_EXPERIMENTAL_STACK_ENABLED: value },
    resolveExperimentalFeature({ feature: "stack", configValue: Effect.undefined }),
  ).pipe(Effect.provide(NodeServices.layer));

describe("resolveExperimentalFeature boolean spellings", () => {
  it.effect.each(["1", "t", "T", "TRUE", "true", "True"])("enables on %s", (value) =>
    Effect.gen(function* () {
      expect(yield* resolveStack(value)).toBe(true);
    }),
  );

  it.effect.each(["tRuE", "tRue", "yes"])("rejects %s", (value) =>
    Effect.gen(function* () {
      const error = yield* resolveStack(value).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ExperimentalFeatureFlagError);
      expect(error.envName).toBe("SUPABASE_EXPERIMENTAL_STACK_ENABLED");
    }),
  );
});

describe("readExperimentalShellOverrides", () => {
  const overrides = (canonical: string, legacy: string) =>
    withConfigEnv(
      { SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: canonical, SUPABASE_EXPERIMENTAL_COMPUTE: legacy },
      readExperimentalShellOverrides("compute"),
    );

  const cases = [
    { canonical: "", legacy: "", expected: [] },
    { canonical: "0", legacy: "", expected: ["SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=0"] },
    { canonical: "", legacy: "false", expected: ["SUPABASE_EXPERIMENTAL_COMPUTE=false"] },
    {
      canonical: "0",
      legacy: "0",
      expected: ["SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=0", "SUPABASE_EXPERIMENTAL_COMPUTE=0"],
    },
    // Unsetting the winning variable lets the legacy one enable the feature.
    { canonical: "0", legacy: "1", expected: ["SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=0"] },
    // The canonical variable wins, so a falsy legacy one is not what turns the feature off.
    { canonical: "1", legacy: "0", expected: [] },
    { canonical: "", legacy: "1", expected: [] },
  ];

  it.effect.each(cases)("canonical=$canonical legacy=$legacy", ({ canonical, legacy, expected }) =>
    Effect.gen(function* () {
      expect(yield* overrides(canonical, legacy)).toEqual(expected);
    }),
  );
});
