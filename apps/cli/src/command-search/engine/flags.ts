import type { MatchInfo } from "minisearch";
import type { SearchFlag } from "../surface/surface.schema.ts";
import { itemAt, type SearchIndex } from "./build-index.ts";
import type { CommandHit } from "./rank.ts";
import { compareText } from "../surface/surface-order.ts";
import {
  COMMON_VALUE_WORDS,
  FLAGS_PER_MATCH,
  MIN_DISTINCTIVE_VALUE_LENGTH,
  SCORE_PRECISION,
} from "./tuning.ts";
import { indexTerm, queryTerm, tokenize } from "./text.ts";

export interface MatchedFlag {
  readonly flag: SearchFlag;
  /** The choice the query asked for, when the flag matched on a value alone. */
  readonly value?: string;
}

export interface FlagHit {
  readonly entryIndex: number;
  readonly flag: SearchFlag;
  readonly score: number;
  readonly match: MatchInfo;
}

/** Fields whose match means the query named the flag. */
const FLAG_NAME_FIELDS: ReadonlySet<string> = new Set(["flagText", "intents"]);
/** Fields of a command that belong to the command itself rather than to its flags. */
const COMMAND_OWN_FIELDS: ReadonlySet<string> = new Set([
  "pathText",
  "shortDescription",
  "intents",
]);

type FlagRole = "suggested" | "named" | "other";

const ROLE_ORDER: Readonly<Record<FlagRole, number>> = { suggested: 0, named: 1, other: 2 };

interface ClassifiedFlag {
  readonly flag: SearchFlag;
  readonly role: FlagRole;
  readonly value?: string;
}

/** Best score first; equal scores by flag name, whatever order the flags came in. */
const byScoreThenName = (a: FlagHit, b: FlagHit): number =>
  Math.round(b.score / SCORE_PRECISION) - Math.round(a.score / SCORE_PRECISION) ||
  compareText(a.flag.name, b.flag.name);

export const searchFlags = (
  index: SearchIndex,
  terms: ReadonlyArray<string>,
): ReadonlyArray<FlagHit> =>
  terms.length === 0
    ? []
    : index.flags
        .search(terms.join(" "))
        .flatMap(({ id, score, match }): Array<FlagHit> => {
          const indexed = itemAt(index.flagEntries, id);
          return indexed === undefined
            ? []
            : [{ entryIndex: indexed.entryIndex, flag: indexed.flag, score, match }];
        })
        .toSorted(byScoreThenName);

/** Whether the words of `phrase` follow one another, as whole words, among the query terms. */
const spellsOut = (phrase: string, terms: ReadonlyArray<string>): boolean => {
  const words = tokenize(phrase).flatMap((word) => indexTerm(word) ?? []);
  const stems = terms.flatMap((term) => indexTerm(term) ?? []);
  return stems.some((_term, at) => words.every((word, offset) => stems[at + offset] === word));
};

/** The choice a query asks for: the one sharing the most terms with it, the one it spells out on a tie. */
const resolveValue = (
  choices: ReadonlyArray<string>,
  matched: ReadonlyArray<string>,
  terms: ReadonlyArray<string>,
): string | undefined => {
  const counts = choices.map((choice) => {
    const tokens = new Set(tokenize(choice).map(indexTerm));
    return matched.filter((term) => tokens.has(term)).length;
  });
  const best = Math.max(0, ...counts);
  if (best === 0) return undefined;
  let candidates = choices.filter((_choice, at) => counts[at] === best);
  if (candidates.length > 1) {
    candidates = candidates.filter((choice) => spellsOut(choice, terms));
  }
  return candidates.length === 1 ? candidates[0] : undefined;
};

/** A value that is a word of its own and not an everyday one: attaching it is unlikely to be a misreading. */
const isDistinctiveValue = (value: string): boolean =>
  /^[a-z]+$/i.test(value) &&
  value.length >= MIN_DISTINCTIVE_VALUE_LENGTH &&
  !COMMON_VALUE_WORDS.has(value.toLowerCase());

/**
 * Whether the query says what the flag is for: a term the flag's description has, that is not one
 * the command itself matched and not a word of the value. "language" names the context of
 * `--lang go`.
 */
const namesContext = (
  match: MatchInfo,
  value: string,
  variants: ReadonlySet<string>,
  own: ReadonlySet<string>,
): boolean => {
  const valueWords = new Set(tokenize(value).map(indexTerm));
  return Object.entries(match).some(
    ([term, fields]) =>
      variants.has(term) &&
      fields.includes("description") &&
      !own.has(term) &&
      !valueWords.has(term),
  );
};

/**
 * Sorts a command's matching flags into the one the query names by value, the ones it names
 * outright, and the rest. At most one flag is suggested by value: a distinctive value, or any value
 * when the query names the flag's context, and the best scoring of those when several qualify. The
 * other flags that matched only by value are then left out.
 */
const classify = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  terms: ReadonlyArray<string>,
): ReadonlyArray<ClassifiedFlag> => {
  const variants = new Set(terms.flatMap((term) => queryTerm(term) ?? []));
  const own = new Set(
    Object.entries(hit.match)
      .filter(([, fields]) => fields.some((field) => COMMAND_OWN_FIELDS.has(field)))
      .map(([term]) => term),
  );
  const analysed = flagHits.map((flagHit) => {
    const matches = Object.entries(flagHit.match);
    const nameMatched = matches.some(([, fields]) =>
      fields.some((field) => FLAG_NAME_FIELDS.has(field)),
    );
    const valueTerms = matches
      .filter(([term, fields]) => variants.has(term) && fields.includes("flagChoices"))
      .map(([term]) => term);
    const valueOnly = !nameMatched && valueTerms.length > 0;
    const value = valueOnly
      ? resolveValue(flagHit.flag.choices ?? [], valueTerms, terms)
      : undefined;
    return { flagHit, matches, valueOnly, value };
  });
  const candidates = analysed.flatMap(({ flagHit, value }) =>
    value !== undefined &&
    (isDistinctiveValue(value) || namesContext(flagHit.match, value, variants, own))
      ? [{ flagHit, value }]
      : [],
  );
  const suggestion = candidates.find(({ value }) => isDistinctiveValue(value)) ?? candidates[0];

  return analysed.flatMap(({ flagHit, matches, valueOnly }): Array<ClassifiedFlag> => {
    if (suggestion?.flagHit === flagHit) {
      return [{ flag: flagHit.flag, role: "suggested", value: suggestion.value }];
    }
    if (valueOnly && suggestion !== undefined) return [];
    const named = matches.some(
      ([term, fields]) =>
        variants.has(term) && !own.has(term) && fields.some((field) => FLAG_NAME_FIELDS.has(field)),
    );
    return [{ flag: flagHit.flag, role: named ? "named" : "other" }];
  });
};

/** The flags to show under a matched command, suggested first, then named, then the rest. */
export const attachFlags = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  terms: ReadonlyArray<string>,
): ReadonlyArray<MatchedFlag> =>
  classify(hit, flagHits, terms)
    .toSorted((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role])
    .slice(0, FLAGS_PER_MATCH)
    .map(({ flag, value }) => (value === undefined ? { flag } : { flag, value }));
