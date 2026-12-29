import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { searchSurfaceShards } from "../../../contract/surface/manifest.ts";
import { SearchSurfaceShard } from "../surface/surface.schema.ts";
import { COMMON_VALUE_WORDS, MIN_DISTINCTIVE_VALUE_LENGTH } from "./tuning.ts";

/** The alphabetic choice values of four or more letters that are not everyday words, each reviewed. */
const DISTINCTIVE_VALUES: ReadonlySet<string> = new Set([
  "apikey",
  "applied",
  "background",
  "critical",
  "csharp",
  "dart",
  "deno",
  "docker",
  "dockerfile",
  "json",
  "micro",
  "migra",
  "node",
  "performance",
  "pgtap",
  "podman",
  "preference",
  "private",
  "python",
  "requests",
  "reverted",
  "saml",
  "security",
  "supabase",
  "swift",
  "toml",
  "typescript",
  "warning",
  "xlarge",
]);

const shards = Effect.runSync(
  Effect.forEach(searchSurfaceShards, (shard) =>
    Schema.decodeUnknownEffect(SearchSurfaceShard)(shard),
  ),
);

const surfaceValues: ReadonlySet<string> = new Set(
  shards
    .flatMap(({ entries }) => entries)
    .flatMap(({ flags }) => flags ?? [])
    .flatMap(({ choices }) => choices ?? [])
    .filter((value) => /^[a-z]+$/i.test(value) && value.length >= MIN_DISTINCTIVE_VALUE_LENGTH),
);

describe("command search choice values", () => {
  it("classifies every alphabetic choice value of four or more letters as common or distinctive", () => {
    const unreviewed = [...surfaceValues].filter(
      (value) => !COMMON_VALUE_WORDS.has(value) && !DISTINCTIVE_VALUES.has(value),
    );
    const stale = [...COMMON_VALUE_WORDS, ...DISTINCTIVE_VALUES].filter(
      (value) => !surfaceValues.has(value),
    );

    const both = [...DISTINCTIVE_VALUES].filter((value) => COMMON_VALUE_WORDS.has(value));

    expect(both).toEqual([]);
    expect(unreviewed.toSorted()).toEqual([]);
    expect(stale.toSorted()).toEqual([]);
  });
});
