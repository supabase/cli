import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { runSupabaseEffect, stripAnsi } from "../../tests/helpers/cli.ts";

const NO_TOKEN = {
  SUPABASE_ACCESS_TOKEN: undefined,
  SUPABASE_PROFILE: undefined,
};
const MISSING_TOKEN = "Access token not provided";
const SIGN_UP =
  "If your human has no Supabase account, ask them to sign up at https://supabase.com/dashboard/sign-up";

describe("agent sign-up hint when no one is logged in", () => {
  it.live("prints the hint before the token error for an agent, without echoing argv", () =>
    Effect.gen(function* () {
      const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
        ["projects", "list", "--agent", "yes", "--output-format", "text"],
        { env: NO_TOKEN },
      );
      const err = stripAnsi(stderr);
      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(err).toContain(SIGN_UP);
      expect(err).toContain("run `supabase login` in their own terminal");
      expect(err.indexOf(SIGN_UP)).toBeLessThan(err.indexOf(MISSING_TOKEN));
      expect(err).not.toContain("projects list");
    }),
  );

  it.live("prints one hint linking the active profile for a detected agent", () =>
    Effect.gen(function* () {
      const { exitCode, stderr } = yield* runSupabaseEffect(
        ["projects", "list", "--profile", "supabase-staging", "--output-format", "text"],
        { env: { ...NO_TOKEN, CLAUDECODE: "1" } },
      );
      const err = stripAnsi(stderr);
      expect(exitCode).toBe(1);
      expect(err.split("https://supabase.green/dashboard/sign-up")).toHaveLength(2);
      expect(err).not.toContain("https://supabase.com/dashboard/sign-up");
    }),
  );

  it.live("leaves the token error unchanged with --agent no", () =>
    Effect.gen(function* () {
      const { exitCode, stderr } = yield* runSupabaseEffect(
        ["projects", "list", "--agent", "no", "--output-format", "text"],
        { env: { ...NO_TOKEN, CLAUDECODE: "1" } },
      );
      expect(exitCode).toBe(1);
      expect(stripAnsi(stderr)).toContain(MISSING_TOKEN);
      expect(stripAnsi(stderr)).not.toContain("sign-up");
    }),
  );

  it.live("keeps stdout one JSON error envelope and puts the hint on stderr", () =>
    Effect.gen(function* () {
      const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
        ["projects", "list", "--agent", "yes", "--output-format", "json"],
        { env: NO_TOKEN },
      );
      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout)).toEqual(
        expect.objectContaining({
          error: expect.objectContaining({
            code: "AccessTokenRequiredError",
          }),
        }),
      );
      expect(stdout).not.toContain("sign-up");
      expect(stripAnsi(stderr)).toContain(SIGN_UP);
    }),
  );

  it.live("emits the hint as a stream-json log event before the error event", () =>
    Effect.gen(function* () {
      const { exitCode, stdout } = yield* runSupabaseEffect(
        ["projects", "list", "--agent", "yes", "--output-format", "stream-json"],
        { env: NO_TOKEN },
      );
      const events = stripAnsi(stdout)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(exitCode).toBe(1);
      expect(events).toEqual([
        expect.objectContaining({
          type: "log",
          message: expect.stringContaining(SIGN_UP),
        }),
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({
            code: "AccessTokenRequiredError",
          }),
        }),
      ]);
    }),
  );
});
