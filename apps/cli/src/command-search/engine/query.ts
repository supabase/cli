import { MAX_QUERY_LENGTH, MAX_QUERY_TERMS } from "./tuning.ts";
import { isClauseBreak, isNegating, isRefusing, isStopword, stem, tokenize } from "./text.ts";

/** The part of a query that is read: at most 500 characters, cut at the last space so no word is split. */
const boundQuery = (query: string): string => {
  if (query.length <= MAX_QUERY_LENGTH) return query;
  const head = query.slice(0, MAX_QUERY_LENGTH);
  if (/\s/.test(query.charAt(MAX_QUERY_LENGTH))) return head;
  const lastSpace = head.search(/\s\S*$/);
  return lastSpace === -1 ? head : head.slice(0, lastSpace);
};

export interface QueryReading {
  /** The words of the query, in order, at most 32. */
  readonly terms: ReadonlyArray<string>;
  /** The terms a negating word governs, up to a clause break. */
  readonly negated: ReadonlyArray<string>;
  /** The terms right after a word such as "don't" or "never", stopwords aside. */
  readonly refused: ReadonlyArray<string>;
  /** The value given right after a flag the query spells out, by flag name: `--size large`. */
  readonly given: ReadonlyMap<string, string>;
  /** The flags the query spells out up to its last kept term, by name: `--import-map`. */
  readonly spelled: ReadonlySet<string>;
  /** The words before the first flag, as a command line would name the command: `db push`. */
  readonly typedPath: string;
}

/** How a command line starts, before the command's own path. */
const PROGRAM_NAME = /^\s*(?:npx\s+)?supabase(?=\s|$)/i;
const FIRST_FLAG = /(?:^|\s)-/;

const typedPathOf = (text: string): string =>
  tokenize((text.split(FIRST_FLAG)[0] ?? "").replace(PROGRAM_NAME, "")).join(" ");

interface QueryWord {
  readonly word: string;
  readonly negated: boolean;
  readonly refused?: boolean;
  readonly at: number;
  /** The flag the word is part of, when the query spells it out. */
  readonly flag?: string;
}

const QUERY_TOKEN = /--[a-z0-9]+(?:[:-][a-z0-9]+)*|[a-z0-9]+|[.,;:()]/g;

/** A flag spelled out with a value after it: `--size large`, `--level=log`. */
const SPELLED_FLAG = /--([a-z0-9]+(?:[:-][a-z0-9]+)*)(?:=|\s+)([a-z0-9][a-z0-9_.-]*)/gi;

/** The value after each flag spelled out before `readUpTo`, as written, for matching to choices. */
const givenValues = (text: string, readUpTo: number): ReadonlyMap<string, string> => {
  const given = new Map<string, string>();
  for (const spelled of text.matchAll(SPELLED_FLAG)) {
    const [whole, flag, value] = spelled;
    if (flag === undefined || value === undefined || spelled.index + whole.length > readUpTo)
      continue;
    if (!given.has(flag.toLowerCase())) given.set(flag.toLowerCase(), value.toLowerCase());
  }
  return given;
};

/**
 * Each word of a query, with whether a negating word earlier in its clause governs it and whether
 * it is the first one after a refusing word. A negating
 * word right after the one that started negation, stopwords aside, cancels it ("do not skip"); any
 * other starts negation again ("without seed without roles").
 */
const queryWords = (text: string): ReadonlyArray<QueryWord> => {
  const words: Array<QueryWord> = [];
  let negating = false;
  let justNegated = false;
  let refusing = false;
  for (const { 0: token, index: at } of text.toLowerCase().matchAll(QUERY_TOKEN)) {
    // The `t` of "don't" is a fragment, not a word between "don" and what follows it.
    const significant = token.length > 1 && !isStopword(token);
    const refused = refusing && significant;
    if (isRefusing(token)) refusing = true;
    else if (significant || isClauseBreak(token)) refusing = false;
    if (token.startsWith("--")) {
      // A spelled flag is a name, not prose: the `no` of `--no-verify-jwt` negates nothing.
      const flag = token.slice(2);
      for (const word of tokenize(flag)) words.push({ word, negated: false, at, flag });
      justNegated = false;
    } else if (isClauseBreak(token)) {
      negating = false;
      justNegated = false;
      if (/[a-z]/.test(token)) words.push({ word: token, negated: false, at });
    } else if (isNegating(token)) {
      words.push({ word: token, negated: false, refused, at });
      negating = !justNegated;
      justNegated = negating;
    } else {
      words.push({ word: token, negated: negating, refused, at });
      if (significant) justNegated = false;
    }
  }
  return words;
};

/**
 * Reads at most the first 500 characters and keeps at most 32 terms. Two adjacent words that join
 * into a command or flag word ("log in" is "login") become one; one-letter words and stopwords are
 * dropped. A negating word only counts for the terms that are kept.
 */
export const readQuery = (query: string, vocabulary: ReadonlySet<string>): QueryReading => {
  const text = boundQuery(query);
  const raw = queryWords(text);
  const joined: Array<QueryWord> = [];
  for (let at = 0; at < raw.length; at += 1) {
    const current = raw[at];
    if (current === undefined) continue;
    const next = raw[at + 1];
    if (next !== undefined && vocabulary.has(stem(current.word + next.word))) {
      joined.push({ ...current, word: current.word + next.word });
      at += 1;
    } else {
      joined.push(current);
    }
  }
  const significant = joined.filter(({ word }) => word.length >= 2 && !isStopword(word));
  const kept = significant.slice(0, MAX_QUERY_TERMS);
  const readUpTo = significant[MAX_QUERY_TERMS]?.at ?? text.length;
  // Read from the words before stopwords are dropped: `--from` and `--to` are flags too.
  const lastRead = significant.length > MAX_QUERY_TERMS ? (kept.at(-1)?.at ?? 0) : text.length;
  return {
    terms: kept.map(({ word }) => word),
    negated: kept.filter(({ negated }) => negated).map(({ word }) => word),
    refused: kept.filter(({ refused }) => refused).map(({ word }) => word),
    given: givenValues(text, readUpTo),
    spelled: new Set(
      raw.flatMap(({ flag, at }) => (flag === undefined || at > lastRead ? [] : [flag])),
    ),
    typedPath: typedPathOf(text),
  };
};

/** The terms of a query: see `readQuery`. */
export const userTerms = (query: string, vocabulary: ReadonlySet<string>): ReadonlyArray<string> =>
  readQuery(query, vocabulary).terms;
