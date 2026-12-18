import type { MatchInfo } from "minisearch";
import { comparePath, compareText } from "../surface/surface-order.ts";
import { itemAt, type IndexedEntry, type SearchIndex } from "./build-index.ts";
import { SCORE_PRECISION } from "./tuning.ts";

export interface CommandHit {
  readonly entryIndex: number;
  readonly indexed: IndexedEntry;
  readonly score: number;
  readonly match: MatchInfo;
}

/** Best score first; equal scores by path, then selection, whatever order the shards came in. */
const byScoreThenPath = (a: CommandHit, b: CommandHit): number =>
  Math.round(b.score / SCORE_PRECISION) - Math.round(a.score / SCORE_PRECISION) ||
  comparePath(a.indexed.entry.path, b.indexed.entry.path) ||
  compareText(a.indexed.entry.selection, b.indexed.entry.selection);

const commandHits = (index: SearchIndex, terms: ReadonlyArray<string>): ReadonlyArray<CommandHit> =>
  terms.length === 0
    ? []
    : index.commands
        .search(terms.join(" "))
        .flatMap(({ id, score, match }): Array<CommandHit> => {
          const indexed = itemAt(index.entries, id);
          return typeof id === "number" && indexed !== undefined
            ? [{ entryIndex: id, indexed, score, match }]
            : [];
        })
        .toSorted(byScoreThenPath);

/** The keys of every group above a path: `a b c` is under `a` and `a b`. */
const ancestorKeys = (path: ReadonlyArray<string>): ReadonlyArray<string> =>
  path.slice(0, -1).map((_segment, at) => path.slice(0, at + 1).join(" "));

/**
 * Matching entries best first. A group is held back when a command below it matches and comes out
 * right after the first such command, so it trails its commands and leads only when none of them
 * match. A group that scores below every command under it is left out.
 */
export const rankCommands = (
  index: SearchIndex,
  terms: ReadonlyArray<string>,
): ReadonlyArray<CommandHit> => {
  const raw = commandHits(index, terms);
  const groupsWithCommand = new Set(
    raw.flatMap(({ indexed }) =>
      indexed.kind === "command" ? ancestorKeys(indexed.entry.path) : [],
    ),
  );
  const ranked: Array<CommandHit> = [];
  const deferred = new Map<string, CommandHit>();
  for (const hit of raw) {
    if (hit.indexed.kind === "group" && groupsWithCommand.has(hit.indexed.key)) {
      deferred.set(hit.indexed.key, hit);
      continue;
    }
    ranked.push(hit);
    if (hit.indexed.kind === "command") {
      for (const key of ancestorKeys(hit.indexed.entry.path)) {
        const group = deferred.get(key);
        if (group !== undefined) {
          ranked.push(group);
          deferred.delete(key);
        }
      }
    }
  }
  return ranked;
};
