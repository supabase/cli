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
import { indexTerm, isNegating, queryTerm, tokenize } from "./text.ts";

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
  /** A switch that turns off what a negating query asks to turn off, shown before the rest of its role. */
  readonly favoured: boolean;
}

/** The first word of a switch that turns something off: `--no-verify-jwt`, `--skip-vault`. */
const OFF_SWITCH_WORDS: ReadonlySet<string> = new Set(["no", "skip", "disable"]);

const isOffSwitch = (flag: SearchFlag): boolean =>
  OFF_SWITCH_WORDS.has(tokenize(flag.name)[0] ?? "");

/** A clause of a flag's text ends at punctuation or at a word that starts a new one. */
const CLAUSE_BREAK = /[.,;:()]|\band\b|\bbut\b/i;

/**
 * The indexed words of what an off switch turns off: its name after the first word, and every word
 * that follows a negating word in the same clause of its description or hints. For
 * `--no-verify-jwt`, "Disable JWT verification for the Function" turns off jwt, verification and
 * function.
 */
const turnedOff = (
  flag: SearchFlag,
): { readonly named: ReadonlySet<string>; readonly all: ReadonlySet<string> } => {
  const [, ...nameWords] = tokenize(flag.name);
  const texts = [flag.description ?? "", ...(flag.hints?.intents ?? [])];
  const governed = texts.flatMap((text) =>
    text.split(CLAUSE_BREAK).flatMap((clause) => {
      const words = tokenize(clause);
      const at = words.findIndex(isNegating);
      return at === -1 ? [] : words.slice(at + 1);
    }),
  );
  const named = new Set(nameWords.flatMap((word) => indexTerm(word) ?? []));
  return { named, all: new Set([...named, ...governed.flatMap((word) => indexTerm(word) ?? [])]) };
};

/**
 * How an off switch reads against a query that names what it turns off: a word of its name, or
 * another word it turns off that the command itself did not match. Under a negating query it is
 * favoured. Otherwise it is dropped when every word it matched is one it turns off or one the
 * command matched: "deploy with jwt verification" asks for the opposite of `--no-verify-jwt`. One
 * that also matched a word saying what it does, such as "delete" for `stop --no-backup`, is kept,
 * and so is one the query does not name.
 */
const polarity = (
  flagHit: FlagHit,
  own: ReadonlySet<string>,
  negated: boolean,
): "favoured" | "dropped" | "neutral" => {
  if (!isOffSwitch(flagHit.flag)) return "neutral";
  const off = turnedOff(flagHit.flag);
  const matched = Object.keys(flagHit.match);
  const named = matched.some(
    (term) => off.named.has(term) || (off.all.has(term) && !own.has(term)),
  );
  if (!named) return "neutral";
  if (negated) return "favoured";
  return matched.every((term) => off.all.has(term) || own.has(term)) ? "dropped" : "neutral";
};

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
 * other flags that matched only by value are then left out, and so is an off switch that a query
 * without a negating word matched only on what it turns off.
 */
const classify = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  terms: ReadonlyArray<string>,
  negated: boolean,
): ReadonlyArray<ClassifiedFlag> => {
  const variants = new Set(terms.flatMap((term) => queryTerm(term) ?? []));
  const own = new Set(
    Object.entries(hit.match)
      .filter(([, fields]) => fields.some((field) => COMMAND_OWN_FIELDS.has(field)))
      .map(([term]) => term),
  );
  const analysed = flagHits.flatMap((flagHit) => {
    const reading = polarity(flagHit, own, negated);
    if (reading === "dropped") return [];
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
    return [{ flagHit, matches, valueOnly, value, favoured: reading === "favoured" }];
  });
  const candidates = analysed.flatMap(({ flagHit, value }) =>
    value !== undefined &&
    (isDistinctiveValue(value) || namesContext(flagHit.match, value, variants, own))
      ? [{ flagHit, value }]
      : [],
  );
  const suggestion = candidates.find(({ value }) => isDistinctiveValue(value)) ?? candidates[0];

  return analysed.flatMap(({ flagHit, matches, valueOnly, favoured }): Array<ClassifiedFlag> => {
    if (suggestion?.flagHit === flagHit) {
      return [{ flag: flagHit.flag, role: "suggested", value: suggestion.value, favoured }];
    }
    if (valueOnly && suggestion !== undefined) return [];
    const named = matches.some(
      ([term, fields]) =>
        variants.has(term) && !own.has(term) && fields.some((field) => FLAG_NAME_FIELDS.has(field)),
    );
    return [{ flag: flagHit.flag, role: named ? "named" : "other", favoured }];
  });
};

/**
 * The flags to show under a matched command, suggested first, then named, then the rest; within
 * each, a favoured off switch comes first. `negated` says whether the query has a negating word.
 */
export const attachFlags = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  terms: ReadonlyArray<string>,
  negated: boolean,
): ReadonlyArray<MatchedFlag> =>
  classify(hit, flagHits, terms, negated)
    .toSorted(
      (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || Number(b.favoured) - Number(a.favoured),
    )
    .slice(0, FLAGS_PER_MATCH)
    .map(({ flag, value }) => (value === undefined ? { flag } : { flag, value }));
