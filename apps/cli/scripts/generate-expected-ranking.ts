import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { searchSurfaceShards } from "../contract/surface/manifest.ts";
import { buildSearchIndex } from "../src/command-search/engine/build-index.ts";
import { searchIndex } from "../src/command-search/engine/engine.ts";
import {
  EVAL_LIMIT,
  recordRanking,
  renderRanking,
} from "../src/command-search/eval/ranking-record.ts";
import { SearchSurfaceShard } from "../src/command-search/surface/surface.schema.ts";

const RANKING_FILE = "src/command-search/eval/expected-ranking.json";

/**
 * Records how the engine ranks the eval queries on the committed surface. Review the diff: a query
 * that gains `miss` is an answer the change made wrong.
 * Usage: pnpm --filter supabase search:ranking:generate
 */
const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shards = yield* Effect.forEach(searchSurfaceShards, (shard) =>
    Schema.decodeUnknownEffect(SearchSurfaceShard)(shard),
  );
  const records = recordRanking((backend) => {
    const index = buildSearchIndex(shards, backend);
    return (query) => searchIndex(index, query, { limit: EVAL_LIMIT });
  });
  yield* fs.writeFileString(
    path.resolve(import.meta.dir, "..", RANKING_FILE),
    renderRanking(records),
  );
  yield* Console.log(`Generated: ${RANKING_FILE}`);
});

if (import.meta.main) {
  BunRuntime.runMain(
    main.pipe(Effect.withSpan("SearchRanking.generate"), Effect.provide(BunServices.layer)),
  );
}
