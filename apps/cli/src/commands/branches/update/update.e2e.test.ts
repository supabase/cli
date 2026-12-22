import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { runSupabaseEffect, withTempHome } from "../../../../tests/helpers/cli.ts";

const E2E_TIMEOUT_MS = 30_000;

describe("supabase branches update", () => {
  it.live(
    "warns on stderr that --status is ignored before the missing access token fails the command",
    () =>
      withTempHome((home) =>
        Effect.gen(function* () {
          const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
            [
              "branches",
              "update",
              "my-branch",
              "--project-ref",
              "abcdefghijklmnopqrst",
              "--status",
              "MIGRATIONS_PASSED",
            ],
            { home: home.dir },
          );
          expect(exitCode).toBe(1);
          expect(stderr).toContain(
            "branches update ignores --status; remove it from your scripts.",
          );
          expect(stderr).toContain("Access token not provided");
          expect(stdout).not.toContain("--status");
        }),
      ),
    E2E_TIMEOUT_MS,
  );
});
