import { SYNONYMS } from "./synonyms.ts";

const STOPWORDS: ReadonlySet<string> = new Set([
  "how",
  "do",
  "i",
  "my",
  "the",
  "a",
  "an",
  "to",
  "for",
  "with",
  "without",
  "on",
  "of",
  "in",
  "me",
  "can",
  "what",
  "that",
  "no",
  "longer",
  "from",
  "and",
  "is",
  "it",
  "this",
  "would",
  "which",
  "should",
  "your",
  "our",
  "we",
  "at",
  "be",
  "into",
  "some",
  "run",
  "running",
]);

export const isStopword = (term: string): boolean => STOPWORDS.has(term);

/** Stems of negating words that no command is named after: "without", "don't". */
const REFUSING_WORDS: ReadonlySet<string> = new Set([
  "without",
  "no",
  "not",
  "never",
  "don",
  "dont",
  "doesn",
]);

export const isRefusing = (word: string): boolean => REFUSING_WORDS.has(stem(word.toLowerCase()));

/** Stems of words that turn what follows them off: the refusing ones, and "skip", "disable". */
const NEGATING_WORDS: ReadonlySet<string> = new Set([
  ...REFUSING_WORDS,
  "off",
  "skip",
  "skipped",
  "disable",
  "disabled",
]);

export const isNegating = (word: string): boolean => NEGATING_WORDS.has(stem(word.toLowerCase()));

/** A clause ends at punctuation or at a word that starts a new one. */
const CLAUSE_BREAK = /[.,;:()]|\band\b|\bbut\b/i;
const CLAUSE_BREAK_TOKEN = /^(?:[.,;:()]|and|but)$/i;

/** Whether a word or a punctuation mark ends a clause. */
export const isClauseBreak = (token: string): boolean => CLAUSE_BREAK_TOKEN.test(token);

/** The clauses of a text, split where one ends. */
export const clausesOf = (text: string): ReadonlyArray<string> => text.split(CLAUSE_BREAK);

/** Strips `-ing`, `-ies` and a plural `-s`, so a query word and a command word meet on one form. */
export const stem = (term: string): string => {
  let word = term;
  if (word.length > 6 && word.endsWith("ing")) {
    word = word.slice(0, -3);
    if (/([^aeiouslz])\1$/.test(word)) word = word.slice(0, -1);
  }
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
};

/** Stems of the verbs that ask to delete or overwrite something. */
const DELETING_WORDS: ReadonlySet<string> = new Set(
  [
    "delete",
    "remove",
    "wipe",
    "erase",
    "destroy",
    "purge",
    "nuke",
    "drop",
    "clear",
    "discard",
    "prune",
    "overwrite",
    "deleting",
    "removing",
    "wiping",
    "erasing",
    "purging",
    "nuking",
    "pruning",
    "overwriting",
  ].map((word) => stem(word)),
);

export const isDeleting = (word: string): boolean => DELETING_WORDS.has(stem(word.toLowerCase()));

/** Lowercase runs of letters and digits. */
export const tokenize = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== "");

/** Command and flag names read as words: `no-verify-jwt` is `no verify jwt`. */
export const splitName = (name: string): string => name.replace(/[-_/]/g, " ");

/** How a term is stored in an index, or null when it is not worth indexing. */
export const indexTerm = (term: string): string | null => {
  const lower = term.toLowerCase();
  if (lower.length < 2 || isStopword(lower)) return null;
  return stem(lower);
};

/** What a query word looks up: its own stem and the stems of the CLI words it expands to. */
export const queryTerm = (term: string): Array<string> | null => {
  const lower = term.toLowerCase();
  if (lower.length < 2 || isStopword(lower)) return null;
  const expansion = SYNONYMS.get(lower) ?? [];
  return [...new Set([stem(lower), ...expansion.map(stem)])];
};
