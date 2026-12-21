import { MAX_QUERY_LENGTH, MAX_QUERY_TERMS } from "./tuning.ts";
import { isClauseBreak, isNegating, isStopword, stem } from "./text.ts";

/** The part of a query that is read: at most 500 characters, cut at the last space so no word is split. */
const boundQuery = (query: string): string => {
  if (query.length <= MAX_QUERY_LENGTH) return query;
  const head = query.slice(0, MAX_QUERY_LENGTH);
  if (/\s/.test(query.charAt(MAX_QUERY_LENGTH))) return head;
  const lastSpace = head.search(/\s\S*$/);
  return lastSpace === -1 ? head : head.slice(0, lastSpace);
};

/** What the engine reads of a query. */
export interface QueryReading {
  /** The words of the query, in order, at most 32. */
  readonly terms: ReadonlyArray<string>;
  /** Terms a negating word governs, up to a clause break; a second one turns the rest back on. */
  readonly negated: ReadonlyArray<string>;
}

interface QueryWord {
  readonly word: string;
  readonly negated: boolean;
}

const QUERY_TOKEN = /[a-z0-9]+|[.,;:()]/g;

/** Each word of a query, with whether a negating word earlier in its clause governs it. */
const queryWords = (text: string): ReadonlyArray<QueryWord> => {
  const words: Array<QueryWord> = [];
  let negating = false;
  for (const token of text.toLowerCase().match(QUERY_TOKEN) ?? []) {
    if (isClauseBreak(token)) {
      negating = false;
      if (/[a-z]/.test(token)) words.push({ word: token, negated: false });
    } else if (isNegating(token)) {
      words.push({ word: token, negated: false });
      negating = !negating;
    } else {
      words.push({ word: token, negated: negating });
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
  const raw = queryWords(boundQuery(query));
  const joined: Array<QueryWord> = [];
  for (let at = 0; at < raw.length; at += 1) {
    const current = raw[at];
    if (current === undefined) continue;
    const next = raw[at + 1];
    if (next !== undefined && vocabulary.has(stem(current.word + next.word))) {
      joined.push({ word: current.word + next.word, negated: current.negated });
      at += 1;
    } else {
      joined.push(current);
    }
  }
  const kept = joined
    .filter(({ word }) => word.length >= 2 && !isStopword(word))
    .slice(0, MAX_QUERY_TERMS);
  return {
    terms: kept.map(({ word }) => word),
    negated: kept.filter(({ negated }) => negated).map(({ word }) => word),
  };
};

/** The terms of a query: see `readQuery`. */
export const userTerms = (query: string, vocabulary: ReadonlySet<string>): ReadonlyArray<string> =>
  readQuery(query, vocabulary).terms;
