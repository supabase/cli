import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Path } from "effect";
import { TestClock } from "effect/testing";

import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import { collectMigrationsList, saveDebugBundle } from "./debug-bundle.ts";

const save = (workdir: string, tempDir: string, migrationsDir: string, id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* saveDebugBundle(fs, path, workdir, tempDir, migrationsDir, {
      id,
      error: "boom",
      migrationSql: "create table t();",
    });
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, mockOutput().layer)));

describe("saveDebugBundle", () => {
  it.effect("writes artifacts and returns the debug directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "debug-" });
      const tempDir = path.join(root, "supabase", ".temp", "pgdelta");
      const debugDir = yield* save(
        root,
        tempDir,
        path.join(root, "supabase", "migrations"),
        "20240101-000000",
      );
      expect(debugDir).toBe(path.join(tempDir, "debug", "20240101-000000"));
      expect(yield* fs.exists(path.join(debugDir, "generated-migration.sql"))).toBe(true);
      expect(yield* fs.readFileString(path.join(debugDir, "error.txt"))).toBe("boom");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails (does not return a path) when the debug directory cannot be created", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Plants a regular file where the `debug` directory needs to be, so the recursive
      // makeDirectory fails.
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "debug-fail-" });
      const tempDir = path.join(root, "pgdelta");
      yield* fs.writeFileString(path.join(root, "pgdelta"), "not a directory");
      const exit = yield* save(
        root,
        tempDir,
        path.join(root, "migrations"),
        "20240101-000000",
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("in legacy state, saving never deletes anything in the checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "debug-legacy-keep-" });
      const pgdelta = path.join(root, "supabase", ".temp", "pgdelta");
      const ownBundle = path.join(pgdelta, "debug", "20240124-000000");
      const outside = path.join(root, "outside");
      const outsideEntry = path.join(outside, "20240124-000000");
      for (const dir of [ownBundle, outsideEntry]) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.utimes(dir, new Date("2024-01-24"), new Date("2024-01-24"));
      }
      /* A repository can commit symlinks under supabase/.temp. */
      yield* fs.makeDirectory(path.join(pgdelta, "v2"), { recursive: true });
      yield* fs.symlink(outside, path.join(pgdelta, "v2", "debug"));
      yield* TestClock.setTime(Date.parse("2024-02-01"));

      yield* save(root, pgdelta, path.join(root, "supabase", "migrations"), "20240201-000000");

      expect(yield* fs.exists(ownBundle)).toBe(true);
      expect(yield* fs.exists(outsideEntry)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("in stack state, saving drops week-old bundles of other worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "debug-stack-prune-" });
      const shared = path.join(home, "tmp", "pgdelta");
      const stale = path.join(shared, "aaaaaaaaaaaaaaaa", "debug", "20240124-000000");
      yield* fs.makeDirectory(stale, { recursive: true });
      yield* fs.utimes(stale, new Date("2024-01-24"), new Date("2024-01-24"));
      yield* TestClock.setTime(Date.parse("2024-02-01"));
      const own = path.join(shared, "bbbbbbbbbbbbbbbb");

      const saved = yield* save(own, own, path.join(own, "migrations"), "20240201-000000");

      expect(yield* fs.exists(stale)).toBe(false);
      expect(yield* fs.exists(saved)).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(BunServices.layer, stackBackendLayer("stack"))),
    ),
  );
});

const collect = (migrationsDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* collectMigrationsList(fs, path, migrationsDir);
  }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, mockOutput().layer)));

describe("collectMigrationsList", () => {
  it.effect("returns migration filenames when the dir is readable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collect-" });
      const migrationsDir = path.join(root, "supabase", "migrations");
      yield* fs.makeDirectory(migrationsDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(migrationsDir, "20240101120000_create.sql"),
        "create table x();",
      );
      const names = yield* collect(migrationsDir);
      expect(names).toEqual(["20240101120000_create.sql"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "swallows an unreadable migrations dir (returns []) so it never masks the primary error",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "collect-fail-" });
        const migrationsPath = path.join(root, "migrations");
        yield* fs.writeFileString(migrationsPath, "not a directory");
        const names = yield* collect(migrationsPath);
        expect(names).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
