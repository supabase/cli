import type { MatchInfo } from "minisearch";
import { comparePath } from "../surface/surface-order.ts";
import { itemAt, type IndexedEntry, type SearchIndex } from "./build-index.ts";
import { SCORE_PRECISION } from "./tuning.ts";

export interface CommandHit {
  readonly entryIndex: number;
  readonly indexed: IndexedEntry;
  readonly score: number;
  readonly match: MatchInfo;
  /** What the query looked up that matched: a term's own stem or a word it expands to. */
  readonly queryTerms: ReadonlyArray<string>;
}

/** Best score first; equal scores by path, whatever order the shards came in. */
const byScoreThenPath = (a: CommandHit, b: CommandHit): number =>
  Math.round(b.score / SCORE_PRECISION) - Math.round(a.score / SCORE_PRECISION) ||
  comparePath(a.indexed.entry.path, b.indexed.entry.path);

const commandHits = (index: SearchIndex, terms: ReadonlyArray<string>): ReadonlyArray<CommandHit> =>
  terms.length === 0
    ? []
    : index.commands
        .search(terms.join(" "))
        .flatMap(({ id, score, match, queryTerms }): Array<CommandHit> => {
          const indexed = itemAt(index.entries, id);
          return typeof id === "number" && indexed !== undefined
            ? [{ entryIndex: id, indexed, score, match, queryTerms }]
            : [];
        });

/** Each entry once, at the better of its own and its admitted score, with its own match details. */
const mergeAdmitted = (
  own: ReadonlyArray<CommandHit>,
  admitted: ReadonlyArray<CommandHit>,
): ReadonlyArray<CommandHit> => {
  const best = new Map(own.map((hit) => [hit.entryIndex, hit]));
  for (const hit of admitted) {
    const current = best.get(hit.entryIndex);
    if (current === undefined) best.set(hit.entryIndex, hit);
    else if (hit.score > current.score) best.set(hit.entryIndex, { ...current, score: hit.score });
  }
  return [...best.values()].toSorted(byScoreThenPath);
};

/** Every matching entry, groups included, merged with the entries their flags admitted, best first. */
export const matchCommands = (
  index: SearchIndex,
  terms: ReadonlyArray<string>,
  admitted: ReadonlyArray<CommandHit> = [],
): ReadonlyArray<CommandHit> => mergeAdmitted(commandHits(index, terms), admitted);

/** The keys of every group above a path: `a b c` is under `a` and `a b`. */
const ancestorKeys = (path: ReadonlyArray<string>): ReadonlyArray<string> =>
  path.slice(0, -1).map((_segment, at) => path.slice(0, at + 1).join(" "));

/**
 * The matches to show, best first. A group that only lists its commands is left out when a command
 * below it matches, since that command is the more specific answer and its path already names the
 * group; such a group shows only when none of its commands match. A group that runs on its own
 * (`logs`, with its own flags) is a command in its own right and always stays. The rule does not
 * depend on which of the two scores higher, so a group never appears for one query and vanishes for
 * a near-identical one.
 */
export const shownCommands = (matches: ReadonlyArray<CommandHit>): ReadonlyArray<CommandHit> => {
  const groupsWithCommand = new Set(
    matches.flatMap(({ indexed }) =>
      indexed.kind === "command" ? ancestorKeys(indexed.entry.path) : [],
    ),
  );
  return matches.filter(
    ({ indexed }) =>
      indexed.kind !== "group" || indexed.entry.runnable || !groupsWithCommand.has(indexed.key),
  );
};
