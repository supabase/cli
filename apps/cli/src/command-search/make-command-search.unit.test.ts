import { describe, expect, it } from "@effect/vitest";
import { Effect, Tracer } from "effect";

import { entry, shardsOf } from "./engine/engine.test-helper.ts";
import { SearchIndexLoadError } from "./errors.ts";
import { loadCommandSearch, makeCommandSearch } from "./make-command-search.ts";

const shards = shardsOf([
  entry("login", { summary: "Log in to Supabase" }),
  entry("start", { summary: "Start the local stack", selection: "legacy" }),
  entry("start", { summary: "Start a named local stack", selection: "stack" }),
]);

const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const builds = () =>
    spans
      .filter((span) => span.name === "CommandSearch.build")
      .map((span) => span.attributes.get("search.selection"));
  return { tracer, builds };
};

describe("makeCommandSearch", () => {
  it.effect("builds each selection's index once, on its first search", () => {
    const { tracer, builds } = recordSpans();
    return Effect.gen(function* () {
      const search = yield* makeCommandSearch(shards);
      expect(builds()).toEqual([]);

      yield* search.search("start local", { limit: 5, selection: "legacy" });
      yield* search.search("log in", { limit: 5, selection: "legacy" });
      expect(builds()).toEqual(["legacy"]);

      yield* search.search("start local", { limit: 5, selection: "stack" });
      expect(builds()).toEqual(["legacy", "stack"]);
    }).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
  });

  it.effect("searches the index of the selection it is given", () =>
    Effect.gen(function* () {
      const search = yield* makeCommandSearch(shards);

      const legacy = yield* search.search("start local", { limit: 5, selection: "legacy" });
      const stack = yield* search.search("start local", { limit: 5, selection: "stack" });

      expect(legacy.matches.map(({ entry: shown }) => shown.summary)).toEqual([
        "Start the local stack",
      ]);
      expect(stack.matches.map(({ entry: shown }) => shown.summary)).toEqual([
        "Start a named local stack",
      ]);
    }),
  );
});

describe("loadCommandSearch", () => {
  it.effect(
    "fails with SearchIndexLoadError naming the shard's position when a shard does not decode",
    () =>
      Effect.gen(function* () {
        const error = yield* loadCommandSearch([
          shards[0],
          { formatVersion: 1, noun: "canary-noun", entries: "canary-entries" },
        ]).pipe(Effect.flip);

        expect(error).toBeInstanceOf(SearchIndexLoadError);
        expect(error.message).toBe("search surface shard 1 does not match its schema");
        expect(error.cause).toBeUndefined();
      }),
  );
});
