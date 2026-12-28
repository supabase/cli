// A linked checkout on the stack backend whose `--stack` names no running stack: the hint must lead
// to a command that the target selector accepts, not to a `--stack`/`--remote` conflict.
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import { runSupabaseEffect, stripAnsi } from "../../../../tests/helpers/cli.ts";

const LINKED_ENV = {
  SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1",
  SUPABASE_PROJECT_ID: "abcdefghijklmnopqrst",
};

const tempProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(dir, "supabase"));
  yield* fs.writeFileString(
    path.join(dir, "supabase", "config.toml"),
    'project_id = "query-stack-e2e"\n',
  );
  return dir;
});

describe("db query on the stack backend in a linked checkout", () => {
  it.live("tells the user to drop --stack before passing --remote", () =>
    Effect.gen(function* () {
      const dir = yield* tempProject;
      const failed = yield* runSupabaseEffect(["db", "query", "select 1", "--stack", "feature"], {
        cwd: dir,
        env: LINKED_ENV,
      });
      expect(failed.exitCode).toBe(1);
      expect(stripAnsi(failed.stderr)).toContain(
        "Run supabase start --stack feature.\nTo use the linked project instead, drop --stack and pass --remote.",
      );

      // Following the hint gets past target selection; the old hint (`--stack` plus `--remote`)
      // failed right there.
      const followed = yield* runSupabaseEffect(["db", "query", "select 1", "--remote"], {
        cwd: dir,
        env: LINKED_ENV,
      });
      expect(stripAnsi(followed.stderr)).not.toContain("cannot be combined with --remote");
      const conflicting = yield* runSupabaseEffect(
        ["db", "query", "select 1", "--stack", "feature", "--remote"],
        { cwd: dir, env: LINKED_ENV },
      );
      expect(stripAnsi(conflicting.stderr)).toContain(
        "--stack selects a local stack and cannot be combined with --remote.",
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
