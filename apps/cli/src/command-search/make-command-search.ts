import { Effect, Schema } from "effect";

import type { CommandSearchOptions, CommandSearchShape } from "./command-search.service.ts";
import { buildSearchIndex } from "./engine/build-index.ts";
import { searchIndex } from "./engine/engine.ts";
import { SearchIndexLoadError } from "./errors.ts";
import { SearchSurfaceShard, type ActiveSelection } from "./surface/surface.schema.ts";

const decodeShard = Schema.decodeUnknownEffect(SearchSurfaceShard);

/**
 * Searches the given shards. Each selection's index is built the first time that selection is
 * searched, and once: a run searches one backend, so the other is never built.
 */
export const makeCommandSearch = (
  shards: ReadonlyArray<SearchSurfaceShard>,
): Effect.Effect<CommandSearchShape> =>
  Effect.gen(function* () {
    const build = (selection: ActiveSelection) =>
      Effect.sync(() => buildSearchIndex(shards, selection)).pipe(
        Effect.tap((index) =>
          Effect.annotateCurrentSpan("search.entry_count", index.entries.length),
        ),
        Effect.withSpan("CommandSearch.build", { attributes: { "search.selection": selection } }),
      );
    const indexes = {
      legacy: yield* Effect.cached(build("legacy")),
      stack: yield* Effect.cached(build("stack")),
    };
    return {
      search: Effect.fn("CommandSearch.search")(function* (
        query: string,
        { limit, selection }: CommandSearchOptions,
      ) {
        const index = yield* indexes[selection];
        const outcome = searchIndex(index, query, { limit });
        yield* Effect.annotateCurrentSpan({
          "search.term_count": outcome.termCount,
          "search.flag_hit_count": outcome.flagHitCount,
          "search.group_count": outcome.matches.length,
        });
        return outcome;
      }),
    };
  });

/** Decodes the committed shards, then searches them. A shard that does not decode is a corrupt build. */
export const loadCommandSearch = (
  rawShards: ReadonlyArray<unknown>,
): Effect.Effect<CommandSearchShape, SearchIndexLoadError> =>
  Effect.gen(function* () {
    const shards = yield* Effect.forEach(rawShards, (raw, position) =>
      decodeShard(raw).pipe(
        Effect.mapError(
          () =>
            new SearchIndexLoadError({
              message: `search surface shard ${position} does not match its schema`,
            }),
        ),
      ),
    );
    const entries = shards.flatMap((shard) => shard.entries);
    yield* Effect.annotateCurrentSpan({
      "search.shard_count": shards.length,
      "search.entry_count": entries.length,
      "search.flag_count": entries.reduce((total, entry) => total + (entry.flags?.length ?? 0), 0),
    });
    return yield* makeCommandSearch(shards);
  });
