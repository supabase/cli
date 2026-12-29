export const COMMAND_BOOST = {
  pathText: 4,
  intents: 3,
  shortDescription: 2,
  description: 1,
  examples: 1,
  argumentText: 0.5,
  flagNames: 0.5,
  category: 0.5,
} as const;

/** Words of the API operation id behind a generated command, such as `v2-get-warehouse-connection`. */
export const OPERATION_ID_BOOST = 0.5;

export const FLAG_BOOST = {
  flagText: 3,
  flagChoices: 3,
  intents: 3,
  description: 1,
} as const;

/** A group ranks slightly below a command with the same text. */
export const GROUP_BOOST = 0.8;

export const FUZZY_DISTANCE = 0.2;
export const FUZZY_MIN_LENGTH = 5;
export const PREFIX_MIN_LENGTH = 3;

export const FLAGS_PER_MATCH = 2;

/** A term found in more than this share of commands says nothing about which one the user means. */
export const GENERIC_SHARE = 0.3;

/** The top match is confident only when more than this share of the distinctive terms are covered. */
export const MIN_COVERAGE = 0.5;

/** And only when it leads the next match outside its own family by at least this share of its score. */
export const MIN_MARGIN = 0.1;

/** Scores closer than this are one score, so a tie is broken by path rather than by float noise. */
export const SCORE_PRECISION = 1e-9;

/** A value this short, or not made of letters only, is too likely to be an ordinary word of the query. */
export const MIN_DISTINCTIVE_VALUE_LENGTH = 4;

/** Choice values that are also everyday words, attached only when the query names what the flag is for. */
export const COMMON_VALUE_WORDS: ReadonlySet<string> = new Set([
  "agent",
  "auto",
  "blocker",
  "builds",
  "debug",
  "editor",
  "error",
  "health",
  "info",
  "internal",
  "large",
  "medium",
  "minor",
  "native",
  "none",
  "notice",
  "other",
  "public",
  "slow",
  "small",
  "user",
  "wait",
  "warn",
  "workaround",
]);

/** The most of a query that is read; the rest is ignored, so a pasted wall of text cannot make a search slow. */
export const MAX_QUERY_LENGTH = 500;
export const MAX_QUERY_TERMS = 32;
