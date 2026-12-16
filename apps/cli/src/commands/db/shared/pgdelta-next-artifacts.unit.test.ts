import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { TestClock } from "effect/testing";

import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import {
  formatPgDeltaNextDebugId,
  pgDeltaNextTempPath,
  savePgDeltaNextDebugArtifacts,
} from "./pgdelta-next-artifacts.ts";
import { legacyProjectStatePaths } from "../../../shared/config/legacy-project-state.paths.ts";

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

const makeBundleAt = (dir: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.utimes(dir, new Date(at), new Date(at));
  });

describe("pg-delta next artifact generation", () => {
  it.effect("writes structured non-cache artifacts and metadata under v2", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pgdelta-next-artifacts-" });
      const debugId = formatPgDeltaNextDebugId(Date.UTC(2024, 0, 2, 3, 4, 5, 678), "diff");
      const pgdeltaDir = legacyProjectStatePaths(path, root).pgdeltaDir;
      const debugDir = yield* savePgDeltaNextDebugArtifacts(fs, path, pgdeltaDir, debugId, "diff", {
        sourceSnapshot: '{"source":true}\n',
        desiredSnapshot: '{"desired":true}\n',
        plan: '{"plan":true}\n',
        diagnostics: [{ origin: "source", code: "PG001", severity: "warning", message: "warning" }],
      });
      const readJson = (file: string) =>
        fs
          .readFileString(path.join(debugDir, file))
          .pipe(Effect.flatMap(Schema.decodeEffect(UnknownFromJsonString)));

      expect(debugId).toBe("20240102-030405-678-diff");
      expect(pgDeltaNextTempPath(path, pgdeltaDir)).not.toBe(pgdeltaDir);
      expect(debugDir).toBe(path.join(pgDeltaNextTempPath(path, pgdeltaDir), "debug", debugId));
      expect(yield* readJson("metadata.json")).toEqual({
        version: 1,
        generation: "v2",
        implementation: "next",
        operation: "diff",
        cacheReusable: false,
        files: ["desired-snapshot.json", "diagnostics.json", "plan.json", "source-snapshot.json"],
      });
      expect(yield* fs.readFileString(path.join(debugDir, "metadata.json"))).toBe(`{
  "version": 1,
  "generation": "v2",
  "implementation": "next",
  "operation": "diff",
  "cacheReusable": false,
  "files": [
    "desired-snapshot.json",
    "diagnostics.json",
    "plan.json",
    "source-snapshot.json"
  ]
}
`);
      expect(yield* readJson("diagnostics.json")).toEqual([
        { origin: "source", code: "PG001", severity: "warning", message: "warning" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("in stack state, saving drops week-old debug bundles of abandoned worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "pgdelta-next-artifacts-" });
      const shared = path.join(home, "tmp", "pgdelta");
      const abandoned = path.join(shared, "aaaaaaaaaaaaaaaa");
      const staleV1 = path.join(abandoned, "debug", "20240124-000000");
      const staleV2 = path.join(
        pgDeltaNextTempPath(path, abandoned),
        "debug",
        "20240124-000000-000-diff",
      );
      const recent = path.join(abandoned, "debug", "20240126-000000");
      const catalogs = path.join(pgDeltaNextTempPath(path, abandoned), "catalogs");
      const notAProject = path.join(shared, "manual", "debug", "20240124-000000");
      const looseFile = path.join(abandoned, "debug", "notes.sql");
      for (const dir of [staleV1, staleV2, catalogs, notAProject]) {
        yield* makeBundleAt(dir, "2024-01-24");
      }
      yield* makeBundleAt(recent, "2024-01-26");
      yield* fs.writeFileString(looseFile, "");
      yield* fs.utimes(looseFile, new Date("2024-01-24"), new Date("2024-01-24"));
      yield* TestClock.setTime(Date.parse("2024-02-01"));

      const saved = yield* savePgDeltaNextDebugArtifacts(
        fs,
        path,
        path.join(shared, "bbbbbbbbbbbbbbbb"),
        "20240201-000000-000-diff",
        "diff",
        {},
      );

      expect(yield* fs.exists(staleV1)).toBe(false);
      expect(yield* fs.exists(staleV2)).toBe(false);
      for (const kept of [recent, catalogs, notAProject, looseFile, saved]) {
        expect(yield* fs.exists(kept)).toBe(true);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(BunServices.layer, stackBackendLayer("stack"))),
    ),
  );

  it.effect("in stack state, saving never deletes through a symlink planted in SUPABASE_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "pgdelta-next-artifacts-" });
      const shared = path.join(sandbox, "home", "tmp", "pgdelta");
      const stale = path.join(shared, "aaaaaaaaaaaaaaaa", "debug", "20240124-000000");
      const outsideDebug = path.join(sandbox, "outside-debug");
      const outsideProject = path.join(sandbox, "outside-project");
      const victims = [
        path.join(outsideDebug, "20240124-000000"),
        path.join(outsideProject, "debug", "20240124-000000"),
      ];
      for (const dir of [stale, ...victims]) yield* makeBundleAt(dir, "2024-01-24");
      yield* fs.makeDirectory(path.join(shared, "cccccccccccccccc"), { recursive: true });
      yield* fs.symlink(outsideDebug, path.join(shared, "cccccccccccccccc", "debug"));
      yield* fs.symlink(outsideProject, path.join(shared, "dddddddddddddddd"));
      yield* TestClock.setTime(Date.parse("2024-02-01"));

      yield* savePgDeltaNextDebugArtifacts(
        fs,
        path,
        path.join(shared, "bbbbbbbbbbbbbbbb"),
        "20240201-000000-000-diff",
        "diff",
        {},
      );

      expect(yield* fs.exists(stale)).toBe(false);
      for (const victim of victims) expect(yield* fs.exists(victim)).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(BunServices.layer, stackBackendLayer("stack"))),
    ),
  );
});
