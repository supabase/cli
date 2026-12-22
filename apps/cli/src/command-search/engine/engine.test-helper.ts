import type {
  ActiveSelection,
  SearchEntry,
  SearchSurfaceShard,
} from "../surface/surface.schema.ts";
import { buildSearchIndex, type SearchIndex } from "./build-index.ts";
import { readQuery } from "./query.ts";
import type { CommandHit } from "./rank.ts";

/** A stable, always-shown entry at a space-separated path; the overrides say everything else. */
export const entry = (path: string, overrides: Partial<SearchEntry> = {}): SearchEntry => ({
  path: path.split(" "),
  runnable: true,
  hasSubcommands: false,
  summary: "",
  stability: "stable",
  selection: "all",
  hints: { intents: [], keywords: [] },
  ...overrides,
});

/** Entries grouped into one shard per top-level command, in the order given. */
export const shardsOf = (
  entries: ReadonlyArray<SearchEntry>,
): ReadonlyArray<SearchSurfaceShard> => {
  const nouns = [...new Set(entries.map(({ path }) => path[0] ?? ""))];
  return nouns.map((noun) => ({
    formatVersion: 1,
    noun,
    entries: entries.filter(({ path }) => path[0] === noun),
  }));
};

export const indexOf = (
  entries: ReadonlyArray<SearchEntry>,
  selection: ActiveSelection = "legacy",
): SearchIndex => buildSearchIndex(shardsOf(entries), selection);

/** The terms of a query, as the engine reads it against an index. */
export const termsOf = (index: SearchIndex, query: string): ReadonlyArray<string> =>
  readQuery(query, index.vocabulary).terms;

/** A ranked hit at a path, for tests of the steps that read hits. */
export const hit = (path: string, score: number): CommandHit => {
  const shown = entry(path);
  return {
    entryIndex: 0,
    indexed: { entry: shown, key: path, kind: "command", category: undefined },
    score,
    match: {},
    queryTerms: [],
  };
};
