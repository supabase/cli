import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema, Tracer } from "effect";

import { searchSurfaceShards } from "../../contract/surface/manifest.ts";
import { commandSearchLayer } from "./command-search.layer.ts";
import { CommandSearch } from "./command-search.service.ts";
import { SearchSurfaceShard } from "./surface/surface.schema.ts";

const CANARY = "xyzzycanary";

const committed = Effect.runSync(
  Effect.forEach(searchSurfaceShards, (shard) =>
    Schema.decodeUnknownEffect(SearchSurfaceShard)(shard),
  ),
);

const withSpans = <A, E>(effect: Effect.Effect<A, E, CommandSearch>) => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return effect.pipe(
    Effect.provide(commandSearchLayer),
    Effect.withTracer(tracer),
    Effect.withTracerEnabled(true),
    Effect.map((value) => ({ value, spans })),
  );
};

describe("commandSearchLayer", () => {
  it.effect(
    "loads the committed surface through the layer and finds branches create for create a preview branch",
    () =>
      Effect.gen(function* () {
        const search = yield* CommandSearch;

        const outcome = yield* search.search("create a preview branch", {
          limit: 3,
          selection: "legacy",
        });

        expect(outcome.matches[0]?.entry.path).toEqual(["branches", "create"]);
      }).pipe(Effect.provide(commandSearchLayer)),
  );

  it.effect("records counts but never the query on its spans", () =>
    Effect.gen(function* () {
      const { spans } = yield* withSpans(
        Effect.gen(function* () {
          const search = yield* CommandSearch;
          return yield* search.search(`${CANARY} create branch`, {
            limit: 5,
            selection: "legacy",
          });
        }),
      );
      const attributesOf = (name: string) =>
        Object.fromEntries(spans.find((span) => span.name === name)?.attributes ?? []);
      const entries = committed.flatMap(({ entries: own }) => own);

      expect(attributesOf("CommandSearch.load")).toEqual({
        "search.shard_count": committed.length,
        "search.entry_count": entries.length,
        "search.flag_count": entries.reduce(
          (total, shown) => total + (shown.flags?.length ?? 0),
          0,
        ),
      });
      expect(attributesOf("CommandSearch.build")).toMatchObject({ "search.selection": "legacy" });
      expect(attributesOf("CommandSearch.search")).toMatchObject({
        "search.term_count": 3,
        "search.match_count": 5,
      });
      const everything = JSON.stringify(
        spans.map((span) => [span.name, Object.fromEntries(span.attributes)]),
      );
      expect(everything).not.toContain(CANARY);
    }),
  );
});
