import { legacyProjectStatePaths } from "../shared/config/legacy-project-state.paths.ts";
import { usesStackState } from "./stack-backend.ts";
import { Effect, type FileSystem, type Path } from "effect";
import { Output } from "../shared/output/output.service.ts";
import { yellow } from "./colors.ts";
import { dockerfileServiceImageRaw } from "../shared/services/dockerfile-images.ts";
import { postgresImageForDbMajorVersion } from "../shared/services/services.shared.ts";
import {
  slimImageForAlias,
  slimImageForCurrentPin,
  slimImagesEnabled,
} from "../shared/services/slim-images.ts";
import { PropOrioleDb } from "../shared/telemetry/event-catalog.ts";
import { recordCommandTelemetry } from "../telemetry/command-telemetry-attributes.ts";

/**
 * Resolves the local Postgres Docker image for commands that run a pg_dump/shadow-DB container
 * (`db dump`, declarative). Promote/extend this if full service-image resolution is ever needed.
 */

// Read per call, not at import time, so `SUPABASE_USE_SLIM_IMAGES` is observed by the resolver
// and by tests that stub the env.
const pgImageRaw = () => dockerfileServiceImageRaw("pg");

/** Replace everything after the first `:` with `tag`. */
function replaceImageTag(image: string, tag: string): string {
  const index = image.indexOf(":");
  return image.slice(0, index + 1) + tag.trim();
}

/**
 * Compares semver, treating a 4th+ dotted component as a build suffix. Returns <0, 0, or >0.
 */
function versionCompare(a: string, b: string): number {
  const split = (v: string): [string, string] => {
    const parts = v.split(".");
    if (parts.length > 3) {
      return [parts.slice(0, 3).join("."), parts.slice(3).join(".").replace(/^0+/, "")];
    }
    return [v, ""];
  };
  const [aMain, aPre] = split(a);
  const [bMain, bPre] = split(b);
  const cmp = compareSemver(aMain, bMain);
  if (cmp !== 0) return cmp;
  return compareSemver(aPre, bPre);
}

function compareSemver(a: string, b: string): number {
  const an = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const bn = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(an.length, bn.length);
  for (let i = 0; i < len; i++) {
    const av = an[i] ?? 0;
    const bv = bn[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

/** Warns on stderr when the local project runs Postgres 14, which is end of life and soon unsupported. */
export const warnIfPostgres14Deprecated = Effect.fn("DbImage.warnIfPostgres14Deprecated")(
  function* (majorVersion: number) {
    if (majorVersion !== 14) return;
    const output = yield* Output;
    yield* output.raw(
      `${yellow("WARNING:")} Postgres 14 reached end of life on November 12, 2026, and the Supabase CLI will drop support for it soon. ` +
        "Upgrade your project to Postgres 17, then set db.major_version = 17 in your project config: " +
        "https://supabase.com/docs/guides/platform/upgrading\n",
      "stderr",
    );
  },
);

/** OrioleDB replaces the Postgres image only on 15/17 projects with a version set. */
export const selectsOrioleDb = (
  orioledbVersion: string | undefined,
  majorVersion: number,
): orioledbVersion is string =>
  orioledbVersion !== undefined &&
  orioledbVersion.length > 0 &&
  (majorVersion === 15 || majorVersion === 17);

/** Records whether the local project selects OrioleDB on the enclosing command event. */
export const recordOrioleDbTelemetry = (
  orioledbVersion: string | undefined,
  majorVersion: number,
) => recordCommandTelemetry({ [PropOrioleDb]: selectsOrioleDb(orioledbVersion, majorVersion) });

/** Leading numeric segment of a pinned image tag (`15.8.1.085` -> 15), or `fallback` if it has none. */
const pinMajorVersion = (pin: string, fallback: number): number => {
  const major = /^\d+/.exec(pin)?.[0];
  return major === undefined ? fallback : Number(major);
};

/**
 * Resolves the Postgres image for `majorVersion`, honoring the pinned version written by
 * `supabase start` to `supabase/.temp/postgres-version`. The tag is only replaced when the
 * configured image is at/above 15.1.0.55. Stack state mode has no `.temp` pin: the bundled
 * image applies, and callers that run it take the stack's selection instead.
 * `effectiveMajorVersion` is the Postgres major of the returned image, which a pin can move away
 * from `majorVersion`.
 */
export const resolveDbImage = Effect.fn("DbImage.resolve")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workdir: string,
  majorVersion: number,
  orioledbVersion?: string,
) {
  const slim = yield* slimImagesEnabled;
  yield* recordOrioleDbTelemetry(orioledbVersion, majorVersion);
  // The OrioleDB tag takes precedence over the default/pinned image.
  if (selectsOrioleDb(orioledbVersion, majorVersion)) {
    const image =
      versionCompare(orioledbVersion, "15.1.1.13") > 0
        ? `supabase/postgres:${orioledbVersion}-orioledb`
        : `supabase/postgres:orioledb-${orioledbVersion}`;
    return {
      image: slimImageForAlias("pg", image, slim),
      configImage: image,
      effectiveMajorVersion: majorVersion,
    };
  }
  const currentRaw = postgresImageForDbMajorVersion(majorVersion) ?? pgImageRaw();
  let appliedPin: string | undefined;
  if (majorVersion > 14 && !(yield* usesStackState)) {
    const pinned = yield* fs
      .readFileString(legacyProjectStatePaths(path, workdir).postgresVersion)
      .pipe(
        Effect.map((s) => s.trim()),
        Effect.orElseSucceed(() => ""),
      );
    if (pinned.length > 0) {
      const colon = currentRaw.indexOf(":");
      const currentTag = colon >= 0 ? currentRaw.slice(colon + 1) : currentRaw;
      if (versionCompare(currentTag, "15.1.0.55") >= 0) {
        appliedPin = pinned;
      }
    }
  }
  // PG14 has no slim build.
  if (majorVersion === 14) {
    return { image: currentRaw, configImage: currentRaw, effectiveMajorVersion: majorVersion };
  }
  const configImage =
    appliedPin !== undefined ? replaceImageTag(currentRaw, appliedPin) : currentRaw;
  return {
    image: slimImageForCurrentPin("pg", currentRaw, appliedPin, slim),
    configImage,
    effectiveMajorVersion:
      appliedPin !== undefined ? pinMajorVersion(appliedPin, majorVersion) : majorVersion,
  };
});
