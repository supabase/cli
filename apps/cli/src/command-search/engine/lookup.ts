import type { SearchIndex } from "./build-index.ts";
import type { CommandHit } from "./rank.ts";
import { tokenize } from "./text.ts";

/** The hit of an entry, or an empty one when no word of the query matched it. */
const hitAt = (
  index: SearchIndex,
  hits: ReadonlyArray<CommandHit>,
  entryIndex: number,
): CommandHit | undefined => {
  const indexed = index.entries[entryIndex];
  return (
    hits.find((hit) => hit.entryIndex === entryIndex) ??
    (indexed === undefined ? undefined : { entryIndex, indexed, score: 0, match: {} })
  );
};

/**
 * The runnable command whose whole path the query types. Ranking adds up scores over many fields,
 * so a command that repeats a word can outscore the one that word names.
 */
export const typedCommand = (
  index: SearchIndex,
  hits: ReadonlyArray<CommandHit>,
  typedPath: string,
): CommandHit | undefined =>
  hitAt(
    index,
    hits,
    index.entries.findIndex(
      ({ entry, key }) => entry.runnable && tokenize(key).join(" ") === typedPath,
    ),
  );
