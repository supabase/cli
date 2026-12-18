import { MAX_QUERY_LENGTH, MAX_QUERY_TERMS } from "./tuning.ts";
import { isNegating, isStopword, stem, tokenize } from "./text.ts";

/** The part of a query that is read: at most 500 characters, cut at the last space so no word is split. */
const boundQuery = (query: string): string => {
  if (query.length <= MAX_QUERY_LENGTH) return query;
  const head = query.slice(0, MAX_QUERY_LENGTH);
  if (/\s/.test(query.charAt(MAX_QUERY_LENGTH))) return head;
  const lastSpace = head.search(/\s\S*$/);
  return lastSpace === -1 ? head : head.slice(0, lastSpace);
};

/**
 * The words of a query, in order, at most 32. Two adjacent words that join into a command or flag
 * word ("log in" is "login") become one; one-letter words and stopwords are dropped.
 */
export const userTerms = (
  query: string,
  vocabulary: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const raw = tokenize(boundQuery(query));
  const joined: Array<string> = [];
  for (let at = 0; at < raw.length; at += 1) {
    const word = raw[at];
    if (word === undefined) continue;
    const next = raw[at + 1];
    if (next !== undefined && vocabulary.has(stem(word + next))) {
      joined.push(word + next);
      at += 1;
    } else {
      joined.push(word);
    }
  }
  return joined.filter((term) => term.length >= 2 && !isStopword(term)).slice(0, MAX_QUERY_TERMS);
};

/** Whether the part of a query that is read has a negating word, as in "deploy without verifying jwt". */
export const negates = (query: string): boolean => tokenize(boundQuery(query)).some(isNegating);
