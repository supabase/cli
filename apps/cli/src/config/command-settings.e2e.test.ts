import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { runSupabaseEffect, stripAnsi } from "../../tests/helpers/cli.ts";

const API_URL_WARNING =
  "WARN: SUPABASE_API_URL has no effect on CLI commands. To use another API, set " +
  "SUPABASE_PROFILE to a profile file.\n";

/** Real-subprocess proof that settings warnings reach stderr, once, through the real Output. */
describe("command settings warnings", () => {
  for (const format of ["text", "json"] as const) {
    it.live(`prints the SUPABASE_API_URL warning on stderr only (${format})`, () =>
      Effect.gen(function* () {
        const { stdout, stderr } = yield* runSupabaseEffect(
          ["projects", "list", "--output-format", format],
          {
            env: {
              SUPABASE_ACCESS_TOKEN: undefined,
              SUPABASE_PROFILE: undefined,
              SUPABASE_API_URL: "https://api.example.test",
            },
          },
        );
        expect(stripAnsi(stderr).split(API_URL_WARNING)).toHaveLength(2);
        expect(stdout).not.toContain("WARN:");
      }),
    );
  }
});
