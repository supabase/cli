import { Effect, Schema } from "effect";
import { searchSurfaceShards } from "../../../contract/surface/manifest.ts";
import { SearchSurfaceShard, type ActiveSelection } from "../surface/surface.schema.ts";
import { buildSearchIndex } from "./build-index.ts";

const committedShards = Effect.runSync(
  Effect.forEach(searchSurfaceShards, (shard) =>
    Schema.decodeUnknownEffect(SearchSurfaceShard)(shard),
  ),
);

/** The index of the committed surface, for tests of what search answers on the real commands. */
export const committedIndex = (backend: ActiveSelection) =>
  buildSearchIndex(committedShards, backend);
