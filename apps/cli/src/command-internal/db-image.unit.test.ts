import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { orioledbVersions } from "@supabase/stack/internal/artifacts";
import { afterEach, beforeEach, vi } from "vitest";

import {
  dockerfileServiceImage,
  dockerfileServiceImageRaw,
} from "../shared/services/dockerfile-images.ts";
import { imageTag } from "../shared/services/slim-images.ts";
import { expectedPinnedImage, GHCR_SLIM_IMAGE_PATTERN } from "../../tests/helpers/slim-images.ts";
import { resolveDbImage } from "./db-image.ts";

const currentPostgres = dockerfileServiceImageRaw("pg");
const currentPostgresTag = imageTag(currentPostgres) ?? "";
// PG15 comes from the Dockerfile's generated `pg15` stage (the single version table), not a
// hardcoded fallback constant.
const pg15Image = dockerfileServiceImageRaw("pg15");
const pg15Tag = imageTag(pg15Image) ?? "";

const withTemp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "db-image-" });
});

const writePin = (workdir: string, pinned: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(workdir, "supabase", ".temp");
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, "postgres-version"), pinned);
  });

const resolve = (workdir: string, majorVersion: number, orioledbVersion?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* resolveDbImage(fs, path, workdir, majorVersion, orioledbVersion);
  }).pipe(Effect.provide(NodeServices.layer));

describe("resolveDbImage", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("resolves the default Postgres image per major version", () =>
    Effect.gen(function* () {
      const dir = yield* withTemp;
      expect(yield* resolve(dir, 15)).toEqual({
        image: pg15Image,
        configImage: pg15Image,
        effectiveMajorVersion: 15,
      });
      expect(yield* resolve(dir, 17)).toEqual({
        image: dockerfileServiceImage("pg", false),
        configImage: currentPostgres,
        effectiveMajorVersion: 17,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rewrites to the OrioleDB image on a 15/17 project", () =>
    Effect.gen(function* () {
      const dir = yield* withTemp;
      // > 15.1.1.13 → `<ver>-orioledb`
      expect(yield* resolve(dir, 17, "16.0.0.1")).toEqual({
        image: "supabase/postgres:16.0.0.1-orioledb",
        configImage: "supabase/postgres:16.0.0.1-orioledb",
        effectiveMajorVersion: 17,
      });
      expect(yield* resolve(dir, 15, "15.1.1.20")).toEqual({
        image: "supabase/postgres:15.1.1.20-orioledb",
        configImage: "supabase/postgres:15.1.1.20-orioledb",
        effectiveMajorVersion: 15,
      });
      // <= 15.1.1.13 → `orioledb-<ver>`
      expect(yield* resolve(dir, 17, "15.1.0.55")).toEqual({
        image: "supabase/postgres:orioledb-15.1.0.55",
        configImage: "supabase/postgres:orioledb-15.1.0.55",
        effectiveMajorVersion: 17,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("pinned version with the slim-images flag on", () => {
    it.effect("slims a pinned OrioleDB tag and keeps an unpinned one on docker.io", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      const [orioledb = ""] = orioledbVersions();
      const orioledbImage = `supabase/postgres:${orioledb}-orioledb`;
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        expect(yield* resolve(dir, 17, orioledb)).toEqual({
          image: expectedPinnedImage("pg", orioledbImage),
          configImage: orioledbImage,
          effectiveMajorVersion: 17,
        });
        expect(yield* resolve(dir, 17, "17.0.0.000")).toEqual({
          image: "supabase/postgres:17.0.0.000-orioledb",
          configImage: "supabase/postgres:17.0.0.000-orioledb",
          effectiveMajorVersion: 17,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });

    it.effect("rewrites the current PG15 default tag to its catalog-pinned slim image", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      const pinned = expectedPinnedImage("pg", pg15Image);
      expect(pinned).toMatch(GHCR_SLIM_IMAGE_PATTERN);
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        expect(yield* resolve(dir, 15)).toEqual({
          image: pinned,
          configImage: pg15Image,
          effectiveMajorVersion: 15,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });

    it.effect("keeps a historical PG15 pin on docker.io", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        yield* writePin(dir, "15.8.1.100");
        expect(yield* resolve(dir, 15)).toEqual({
          image: "supabase/postgres:15.8.1.100",
          configImage: "supabase/postgres:15.8.1.100",
          effectiveMajorVersion: 15,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });

    it.effect("reports the pinned image's major when it differs from the configured one", () =>
      Effect.gen(function* () {
        const dir = yield* withTemp;
        yield* writePin(dir, "15.8.1.100");
        expect(yield* resolve(dir, 17)).toEqual({
          image: "supabase/postgres:15.8.1.100",
          configImage: "supabase/postgres:15.8.1.100",
          effectiveMajorVersion: 15,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("rewrites a current PG15 pin to its catalog-pinned slim image", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      const pinned = expectedPinnedImage("pg", pg15Image);
      expect(pinned).toMatch(GHCR_SLIM_IMAGE_PATTERN);
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        yield* writePin(dir, pg15Tag);
        expect(yield* resolve(dir, 15)).toEqual({
          image: pinned,
          configImage: pg15Image,
          effectiveMajorVersion: 15,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });

    it.effect("keeps a historical default-major pin on docker.io", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        yield* writePin(dir, "17.9.9.999");
        expect(yield* resolve(dir, 17)).toEqual({
          image: "supabase/postgres:17.9.9.999",
          configImage: "supabase/postgres:17.9.9.999",
          effectiveMajorVersion: 17,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });

    it.effect("rewrites the current Dockerfile pin to its catalog-pinned slim image", () => {
      vi.stubEnv("SUPABASE_USE_SLIM_IMAGES", "true");
      const pinned = expectedPinnedImage("pg", currentPostgres);
      expect(pinned).toMatch(GHCR_SLIM_IMAGE_PATTERN);
      return Effect.gen(function* () {
        const dir = yield* withTemp;
        yield* writePin(dir, currentPostgresTag);
        expect(yield* resolve(dir, 17)).toEqual({
          image: pinned,
          configImage: currentPostgres,
          effectiveMajorVersion: 17,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    });
  });
});
