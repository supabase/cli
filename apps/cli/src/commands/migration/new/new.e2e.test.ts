import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import { runSupabaseEffect, stripAnsi } from "../../../../tests/helpers/cli.ts";

const E2E_TIMEOUT_MS = 30_000;

describe("supabase migration new", () => {
  it.live(
    "copies piped SQL and prints one path relative to an explicit workdir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "sb-mig-new-e2e-" });
        const workdir = path.join(cwd, "workspace");
        yield* fs.makeDirectory(workdir);
        const stdin = "select 1;\n";

        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["migration", "new", "create_widgets", "--workdir", workdir, "--output-format", "text"],
          { cwd, stdin },
        );

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        const migrations = path.join(workdir, "supabase", "migrations");
        const files = yield* fs.readDirectory(migrations);
        expect(files).toHaveLength(1);
        const file = files[0]!;
        expect(file).toMatch(/^\d{14}_create_widgets\.sql$/u);
        const relative = path.join("supabase", "migrations", file);
        expect(stripAnsi(stdout)).toBe(`Created new migration at ${relative}\n`);
        expect(yield* fs.readFileString(path.join(workdir, relative))).toBe(stdin);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "rejects a nested migration name and creates nothing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "sb-mig-new-e2e-" });
        const workdir = path.join(cwd, "workspace");
        yield* fs.makeDirectory(workdir);

        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          [
            "migration",
            "new",
            "nested/create_widgets",
            "--workdir",
            workdir,
            "--output-format",
            "text",
          ],
          { cwd },
        );

        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stripAnsi(stderr)).toContain(
          'invalid migration name: "nested/create_widgets" must not contain "/" or "\\"',
        );
        expect(yield* fs.exists(path.join(workdir, "supabase", "migrations"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    E2E_TIMEOUT_MS,
  );
});
