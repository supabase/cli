/*
 * The eval query sets are a regression check on the ranking, not a metric to chase. The counts in
 * expected-ranking.json are what the engine produces on the committed surface, and the test below
 * fails on any difference.
 *
 * A change that moves a count updates expected-ranking.json in the same pull request, so the diff
 * shows the effect. Lowering a count needs the reviewer's explicit agreement.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { searchSurfaceShards } from "../../../contract/surface/manifest.ts";
import { buildSearchIndex } from "../engine/build-index.ts";
import { searchIndex } from "../engine/engine.ts";
import { SearchSurfaceShard } from "../surface/surface.schema.ts";
import expectedRankingJson from "./expected-ranking.json";
import { basicQueries } from "./queries/basic.ts";
import { coverageQueries } from "./queries/coverage.ts";
import { paraphraseQueries } from "./queries/paraphrase.ts";
import { isNegative, parseExpectedId, type QuerySet } from "./query-set.ts";
import { scoreSet } from "./ranking-check.ts";

const SliceScore = Schema.Struct({
  positives: Schema.Int,
  top1: Schema.Int,
  top3: Schema.Int,
  recall10: Schema.Int,
  confidentWrong: Schema.Int,
  mrr: Schema.Finite,
});

const Backend = Schema.Literals(["legacy", "stack"]);

const ExpectedRanking = Schema.Array(
  Schema.Struct({
    set: Schema.String,
    backend: Backend,
    overall: SliceScore,
    command: SliceScore,
    flag: SliceScore,
    negatives: Schema.Int,
    negativesRejected: Schema.Int,
  }),
);

const sets: ReadonlyArray<QuerySet> = [basicQueries, paraphraseQueries, coverageQueries];
const backends = ["legacy", "stack"] as const;

/** The most results a user can ask for. */
const LIMIT = 10;

const shards = Effect.runSync(
  Effect.forEach(searchSurfaceShards, (shard) =>
    Schema.decodeUnknownEffect(SearchSurfaceShard)(shard),
  ),
);

describe("command search eval queries", () => {
  it("every expected id names a command or flag in the committed surface", () => {
    const flagsByPath = new Map<string, Set<string>>();
    for (const { entries } of shards) {
      for (const { path, flags } of entries) {
        const names = flagsByPath.get(path.join(" ")) ?? new Set<string>();
        for (const { name } of flags ?? []) names.add(name);
        flagsByPath.set(path.join(" "), names);
      }
    }
    const problems = sets.flatMap(({ id, queries }) =>
      queries.flatMap((query) => {
        if (isNegative(query)) return [];
        const parsed = query.expect.map(parseExpectedId);
        const kind = parsed.some(({ flag }) => flag !== undefined) ? "flag" : "command";
        return [
          ...(kind === query.kind ? [] : [`${id}: "${query.q}" is labelled ${query.kind}`]),
          ...parsed.flatMap(({ path, flag }) => {
            const flags = flagsByPath.get(path);
            if (flags === undefined) return [`${id}: "${query.q}" expects unknown command ${path}`];
            return flag === undefined || flags.has(flag)
              ? []
              : [`${id}: "${query.q}" expects unknown flag --${flag} on ${path}`];
          }),
        ];
      }),
    );

    expect(problems).toEqual([]);
  });

  it.effect("each eval query set still ranks as expected-ranking.json records", () =>
    Effect.gen(function* () {
      const recorded = yield* Schema.decodeUnknownEffect(ExpectedRanking)(expectedRankingJson);
      const actual = backends.flatMap((backend) => {
        const index = buildSearchIndex(shards, backend);
        return sets.map((set) => ({
          set: set.id,
          backend,
          ...scoreSet(set, (query) => searchIndex(index, query, { limit: LIMIT })),
        }));
      });

      expect(recorded).toEqual(actual);
    }),
  );
});
