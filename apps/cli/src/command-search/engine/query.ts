import { isStopword, stem, tokenize } from "./text.ts";

/**
 * The words of a query, in order. Two adjacent words that join into a command or flag word
 * ("log in" is "login") become one; one-letter words and stopwords are dropped.
 */
export const userTerms = (
  query: string,
  vocabulary: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const raw = tokenize(query);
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
  return joined.filter((term) => term.length >= 2 && !isStopword(term));
};
