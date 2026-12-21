/*
 * The eval query sets are a regression check on the ranking, not a metric to chase.
 * expected-ranking.json records each query's rank and confidence, and the counts over them, as the
 * engine produces them on the committed surface. The test below fails on any difference.
 *
 * A change that moves a query or a count updates expected-ranking.json in the same pull request, so the diff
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
import { isNegative, parseExpectedId, type ExpectedId, type QuerySet } from "./query-set.ts";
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
    queries: Schema.Array(
      Schema.Struct({
        q: Schema.String,
        rank: Schema.optionalKey(Schema.Int),
        confident: Schema.Boolean,
      }),
    ),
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
  it("every expected and rejected id names a command, flag or choice in the committed surface", () => {
    const flagsByPath = new Map<string, Map<string, ReadonlyArray<string>>>();
    for (const { entries } of shards) {
      for (const { path, flags } of entries) {
        const choicesByName =
          flagsByPath.get(path.join(" ")) ?? new Map<string, ReadonlyArray<string>>();
        for (const { name, choices } of flags ?? []) choicesByName.set(name, choices ?? []);
        flagsByPath.set(path.join(" "), choicesByName);
      }
    }
    const problems = sets.flatMap(({ id, queries }) =>
      queries.flatMap((query) => {
        if (isNegative(query)) return [];
        const parsed = query.expect.map(parseExpectedId);
        const kind = parsed.some(({ flag }) => flag !== undefined) ? "flag" : "command";
        const unknown = (verb: string, ids: ReadonlyArray<ExpectedId>) =>
          ids.flatMap(({ path, flag, value }) => {
            const flags = flagsByPath.get(path);
            if (flags === undefined) return [`${id}: "${query.q}" ${verb} unknown command ${path}`];
            if (flag === undefined) return [];
            const choices = flags.get(flag);
            if (choices === undefined) {
              return [`${id}: "${query.q}" ${verb} unknown flag --${flag} on ${path}`];
            }
            return value === undefined || choices.includes(value)
              ? []
              : [`${id}: "${query.q}" ${verb} --${flag}=${value}, which is not a choice`];
          });
        const rejected = (query.reject ?? []).map(parseExpectedId);
        return [
          ...(kind === query.kind ? [] : [`${id}: "${query.q}" is labelled ${query.kind}`]),
          ...unknown("expects", parsed),
          ...unknown("rejects", rejected),
          ...rejected.flatMap(({ path, flag }) =>
            flag === undefined ? [`${id}: "${query.q}" rejects ${path} without naming a flag`] : [],
          ),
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
