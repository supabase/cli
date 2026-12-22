import { Effect, Layer } from "effect";

import { CommandSearch } from "./command-search.service.ts";
import { SearchIndexLoadError } from "./errors.ts";

/**
 * The engine, MiniSearch and the committed surface load here, by dynamic import, the first time
 * something needs search. Commands that never search never pay for them.
 */
export const commandSearchLayer = Layer.effect(
  CommandSearch,
  Effect.gen(function* () {
    const [{ loadCommandSearch }, { searchSurfaceShards }] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          import("./make-command-search.ts"),
          import("../../contract/surface/manifest.ts"),
        ]),
      catch: (cause) =>
        new SearchIndexLoadError({
          message: "the command search index could not be loaded",
          cause,
        }),
    });
    return CommandSearch.of(yield* loadCommandSearch(searchSurfaceShards));
  }).pipe(Effect.withSpan("CommandSearch.load")),
);
