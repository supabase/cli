import type { MatchInfo } from "minisearch";
import type { SearchEntry, SearchFlag } from "../surface/surface.schema.ts";
import { itemAt, type SearchIndex } from "./build-index.ts";
import type { CommandHit } from "./rank.ts";
import { compareText } from "../surface/surface-order.ts";
import {
  COMMAND_BOOST,
  COMMON_VALUE_WORDS,
  FLAG_BOOST,
  FLAGS_PER_MATCH,
  GROUP_BOOST,
  MIN_DISTINCTIVE_VALUE_LENGTH,
  PREFIX_MIN_LENGTH,
  SCORE_PRECISION,
} from "./tuning.ts";
import { clausesOf, indexTerm, isDeleting, isNegating, queryTerm, tokenize } from "./text.ts";
import type { QueryReading } from "./query.ts";

export interface MatchedFlag {
  readonly flag: SearchFlag;
  /** The choice the query asked for. */
  readonly value?: string;
}

export interface FlagHit {
  readonly entryIndex: number;
  readonly flag: SearchFlag;
  readonly score: number;
  readonly match: MatchInfo;
  /** What the query looked up that matched: a term's own stem or a word it expands to. */
  readonly queryTerms: ReadonlyArray<string>;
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
  /** A flag that turns off what the query asks to turn off, shown before the rest of its role. */
  readonly favoured: boolean;
}

/** The first word of a switch that turns something off: `--no-verify-jwt`, `--skip-vault`. */
const OFF_SWITCH_WORDS: ReadonlySet<string> = new Set(["no", "skip", "disable"]);

const isOffSwitch = (flag: SearchFlag): boolean =>
  OFF_SWITCH_WORDS.has(tokenize(flag.name)[0] ?? "");

/**
 * The indexed words of what a flag turns off: for an off switch, its name after the first word,
 * and for any flag, every word that follows a negating word in the same clause of its description
 * or hints. For `--no-verify-jwt`, "Disable JWT verification for the Function" turns off jwt,
 * verification and function; for `--apply`, "… without prompting" turns off prompting.
 */
const turnedOff = (
  flag: SearchFlag,
): { readonly named: ReadonlySet<string>; readonly all: ReadonlySet<string> } => {
  const [, ...nameWords] = isOffSwitch(flag) ? tokenize(flag.name) : [];
  const texts = [flag.description ?? "", ...(flag.hints?.intents ?? [])];
  const governed = texts.flatMap((text) =>
    clausesOf(text).flatMap((clause) => {
      const words = tokenize(clause);
      const at = words.findIndex(isNegating);
      return at === -1 ? [] : words.slice(at + 1);
    }),
  );
  const named = new Set(nameWords.flatMap((word) => indexTerm(word) ?? []));
  return { named, all: new Set([...named, ...governed.flatMap((word) => indexTerm(word) ?? [])]) };
};

/**
 * How a flag reads against what the query turns on and off (`negatedWordOf`). The negated words that
 * hit what it turns off agree with it ("without jwt verification" and `--no-verify-jwt`); those
 * that hit its name or choice, or another word of it the command did not match, contradict it
 * ("without deleting data" and `--no-backup`). More contradicting words drop it; otherwise any
 * agreeing word favours it. With no negated hit, it is dropped when the query names what it turns
 * off and it matched nothing else ("with jwt verification").
 */
const polarity = (
  flagHit: FlagHit,
  own: ReadonlySet<string>,
  negatedWordOf: (term: string) => string | undefined,
): "favoured" | "dropped" | "neutral" => {
  const off = turnedOff(flagHit.flag);
  const turnsOff = (term: string) => off.named.has(term) || (off.all.has(term) && !own.has(term));
  const contradicts = ([term, fields]: readonly [string, ReadonlyArray<string>]) =>
    !off.all.has(term) &&
    (!own.has(term) ||
      fields.some((field) => FLAG_NAME_FIELDS.has(field) || field === "flagChoices"));
  const matches = Object.entries(flagHit.match);
  // Each negated query word counts once, however many indexed words it matched.
  const agreeing = new Set<string>();
  const contradicting = new Set<string>();
  for (const match of matches) {
    const word = negatedWordOf(match[0]);
    if (word === undefined) continue;
    if (turnsOff(match[0])) agreeing.add(word);
    else if (contradicts(match)) contradicting.add(word);
  }
  for (const word of agreeing) contradicting.delete(word);
  if (contradicting.size > agreeing.size) return "dropped";
  if (agreeing.size > 0) return "favoured";
  // A negating word the query cancelled ("do not disable") says nothing about the flag.
  const matched = matches.map(([term]) => term).filter((term) => !isNegating(term));
  if (!matched.some(turnsOff)) return "neutral";
  return matched.every((term) => off.all.has(term) || own.has(term)) ? "dropped" : "neutral";
};

/**
 * The negated query word a word a flag matched comes from, if any: a variant of it, or a word it is
 * a prefix of, as the index matches prefixes. A word the query also turns on comes from none.
 */
const negationOf = ({ terms, negated }: QueryReading): ((term: string) => string | undefined) => {
  const turnedOn = variantsOf(terms.filter((term) => !negated.includes(term)));
  const variants = negated.flatMap((word) =>
    [...variantsOf([word])]
      .filter((variant) => !turnedOn.has(variant))
      .map((variant) => ({ word, variant })),
  );
  return (term) =>
    turnedOn.has(term)
      ? undefined
      : variants.find(
          ({ variant }) =>
            term === variant || (variant.length >= PREFIX_MIN_LENGTH && term.startsWith(variant)),
        )?.word;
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
        .flatMap(({ id, score, match, queryTerms }): Array<FlagHit> => {
          const indexed = itemAt(index.flagEntries, id);
          return indexed === undefined
            ? []
            : [{ entryIndex: indexed.entryIndex, flag: indexed.flag, score, match, queryTerms }];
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

interface AnalysedFlag {
  readonly flagHit: FlagHit;
  readonly matches: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
  /** Whether the flag matched on a choice value and not on its name. */
  readonly valueOnly: boolean;
  /** The choice the query asks for, when it matched only by value and one choice fits. */
  readonly value: string | undefined;
  /** The query terms that matched one of the flag's choices and not its name. */
  readonly givenTerms: ReadonlyArray<string>;
}

const analyse = (
  flagHit: FlagHit,
  variants: ReadonlySet<string>,
  terms: ReadonlyArray<string>,
): AnalysedFlag => {
  const matches = Object.entries(flagHit.match);
  const nameMatched = matches.some(([, fields]) =>
    fields.some((field) => FLAG_NAME_FIELDS.has(field)),
  );
  const valueTerms = matches
    .filter(([term, fields]) => variants.has(term) && fields.includes("flagChoices"))
    .map(([term]) => term);
  const valueOnly = !nameMatched && valueTerms.length > 0;
  const choices = flagHit.flag.choices ?? [];
  const value = valueOnly ? resolveValue(choices, valueTerms, terms) : undefined;
  const givenTerms = matches
    .filter(
      ([term, fields]) =>
        valueTerms.includes(term) && !fields.some((field) => FLAG_NAME_FIELDS.has(field)),
    )
    .map(([term]) => term);
  return { flagHit, matches, valueOnly, value, givenTerms };
};

/** Whether the query names the flag with a term the command did not match on its own. */
const isNamed = (
  { matches }: AnalysedFlag,
  variants: ReadonlySet<string>,
  own: ReadonlySet<string>,
): boolean =>
  matches.some(
    ([term, fields]) =>
      variants.has(term) && !own.has(term) && fields.some((field) => FLAG_NAME_FIELDS.has(field)),
  );

/** Whether the query has a word of the flag's name or a longer form of one ("recursively"). */
const hasNameWord = ({ matches }: AnalysedFlag, variants: ReadonlySet<string>): boolean =>
  matches.some(
    ([term, fields]) =>
      fields.includes("flagText") &&
      (variants.has(term) ||
        (term.length >= PREFIX_MIN_LENGTH &&
          [...variants].some((variant) => variant.startsWith(term)))),
  );

/** Whether the command declares that the flag makes it delete or overwrite data. */
const isDestructive = ({ impact }: SearchEntry, { name }: SearchFlag): boolean =>
  impact?.when?.some(({ flag, impact: level }) => flag === name && level === "destructive") ??
  false;

/**
 * Whether a flag that the query does not spell out may be shown. Sharing a word of its description
 * is enough for most, but not for one that removes a safeguard or deletes data. An off switch has
 * to be named or have what it turns off negated. A destructive flag has to be named or asked for
 * with a deletion verb; naming a destructive off switch names what it deletes, so that one needs
 * the verb or the negation ("without a backup").
 */
const isAskedFor = (
  flag: AnalysedFlag & { readonly favoured: boolean },
  entry: SearchEntry,
  variants: ReadonlySet<string>,
  own: ReadonlySet<string>,
  asksToDelete: boolean,
): boolean => {
  const offSwitch = isOffSwitch(flag.flagHit.flag);
  if (isDestructive(entry, flag.flagHit.flag)) {
    return asksToDelete || (offSwitch ? flag.favoured : hasNameWord(flag, variants));
  }
  if (!offSwitch || flag.favoured) return true;
  // The word that turns something off does not say what: "disable telemetry" names no SSL flag.
  const naming = flag.matches.filter(([term]) => !isNegating(term));
  return isNamed({ ...flag, matches: naming }, variants, own);
};

/** The value the query asks for, when it may be shown: a distinctive one, or any when the query names its context. */
const suggestibleValue = (
  { flagHit, value }: AnalysedFlag,
  variants: ReadonlySet<string>,
  own: ReadonlySet<string>,
): string | undefined =>
  value !== undefined &&
  (isDistinctiveValue(value) || namesContext(flagHit.match, value, variants, own))
    ? value
    : undefined;

const variantsOf = (terms: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(terms.flatMap((term) => queryTerm(term) ?? []));

const NOTHING_OWN: ReadonlySet<string> = new Set();

/**
 * Whether a flag hit points at its command even when nothing else of the command matched: the
 * query names the flag or one of its aliases, or asks for a choice of it that may be shown. A flag
 * that matched only on its description or its hints does not: one everyday word shared with a
 * long hint says little about which command the user means.
 */
const pointsAtCommand = (flagHit: FlagHit, terms: ReadonlyArray<string>): boolean => {
  const variants = variantsOf(terms);
  const analysed = analyse(flagHit, variants, terms);
  return (
    analysed.matches.some(([term, fields]) => variants.has(term) && fields.includes("flagText")) ||
    suggestibleValue(analysed, variants, NOTHING_OWN) !== undefined
  );
};

/**
 * What a flag hit's score is worth to its command: the weight the command index gives a flag's
 * name over the weight the flag index gives it. Naming a flag is then no stronger evidence for its
 * command when the match comes from the flag index than when it comes from the command index.
 */
const ADMISSION_SCALE = COMMAND_BOOST.flagNames / FLAG_BOOST.flagText;

/**
 * A candidate for each command that a flag hit points at, scored from its best such hit (equal
 * scores by flag name, as the hits come in). A group's candidate is weighted as the command index
 * weights a group, so it still ranks below a command with the same evidence.
 */
export const admittedCommands = (
  index: SearchIndex,
  flagHits: ReadonlyArray<FlagHit>,
  terms: ReadonlyArray<string>,
): ReadonlyArray<CommandHit> => {
  const admitted = new Map<number, CommandHit>();
  for (const flagHit of flagHits) {
    if (admitted.has(flagHit.entryIndex) || !pointsAtCommand(flagHit, terms)) continue;
    const indexed = itemAt(index.entries, flagHit.entryIndex);
    if (indexed === undefined) continue;
    const weight = indexed.kind === "group" ? ADMISSION_SCALE * GROUP_BOOST : ADMISSION_SCALE;
    admitted.set(flagHit.entryIndex, {
      entryIndex: flagHit.entryIndex,
      indexed,
      score: flagHit.score * weight,
      match: {},
      queryTerms: [],
    });
  }
  return [...admitted.values()];
};

/** The choice given right after a flag the query spells out, as on a command line: `--size large`. */
const givenChoice = (
  { name, choices }: SearchFlag,
  { given }: QueryReading,
): string | undefined => {
  const value = given.get(name);
  return choices?.find((choice) => choice.toLowerCase() === value);
};

/**
 * Sorts a command's matching flags into the one suggested with a value, the ones the query names
 * outright, and the rest. At most one flag is suggested with a value. A flag the query spells out
 * with one of its choices after it comes first. Then a flag the query names, with one of its
 * choices: the query said which flag the value is for. Failing that, a flag that matched only by
 * value: one with a distinctive value comes first, then one whose context the query names, each
 * in score order. The other flags that matched only by value are then left out,
 * and so is a flag whose polarity the query contradicts (see `polarity`) or that is unsafe to show
 * unasked (see `isAskedFor`).
 */
const classify = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  reading: QueryReading,
): ReadonlyArray<ClassifiedFlag> => {
  const { terms, spelled, negated } = reading;
  const variants = variantsOf(terms);
  const asksToDelete = terms.some((term) => isDeleting(term) && !negated.includes(term));
  const negatedWordOf = negationOf(reading);
  const own = new Set(
    Object.entries(hit.match)
      .filter(([, fields]) => fields.some((field) => COMMAND_OWN_FIELDS.has(field)))
      .map(([term]) => term),
  );
  const analysed = flagHits.flatMap((flagHit) => {
    const analysis = analyse(flagHit, variants, terms);
    // A flag the query spells out is what the user asked for, whatever the prose around it says.
    if (spelled.has(flagHit.flag.name)) return [{ ...analysis, favoured: false }];
    const reads = polarity(flagHit, own, negatedWordOf);
    const flag = { ...analysis, favoured: reads === "favoured" };
    return reads !== "dropped" && isAskedFor(flag, hit.indexed.entry, variants, own, asksToDelete)
      ? [flag]
      : [];
  });
  const candidates = analysed.flatMap((flag) => {
    const value = suggestibleValue(flag, variants, own);
    return value === undefined ? [] : [{ flagHit: flag.flagHit, value }];
  });
  // The choice a query gives alongside the name of the flag it is for: "fail on warning" gives
  // `warning` to `--fail-on`. A word that names the command is not one: in "filter logs by level",
  // "logs" names `logs`, not the `log` choice of its `--level`.
  const commandWords = new Set(
    Object.entries(hit.match)
      .filter(([, fields]) => fields.includes("pathText"))
      .map(([term]) => term),
  );
  const [namedChoice] = analysed.flatMap((flag) => {
    if (!isNamed(flag, variants, own)) return [];
    const given = flag.givenTerms.filter((term) => !commandWords.has(term));
    const value =
      given.length > 0 ? resolveValue(flag.flagHit.flag.choices ?? [], given, terms) : undefined;
    return value === undefined ? [] : [{ flagHit: flag.flagHit, value }];
  });
  const [spelledChoice] = analysed.flatMap(({ flagHit }) => {
    const value = givenChoice(flagHit.flag, reading);
    return value === undefined ? [] : [{ flagHit, value }];
  });
  const suggestion =
    spelledChoice ??
    namedChoice ??
    candidates.find(({ value }) => isDistinctiveValue(value)) ??
    candidates[0];

  return analysed.flatMap((flag): Array<ClassifiedFlag> => {
    const { flagHit, valueOnly, favoured } = flag;
    if (suggestion?.flagHit === flagHit) {
      return [{ flag: flagHit.flag, role: "suggested", value: suggestion.value, favoured }];
    }
    if (valueOnly && suggestion !== undefined) return [];
    return [
      { flag: flagHit.flag, role: isNamed(flag, variants, own) ? "named" : "other", favoured },
    ];
  });
};

/**
 * The flags to show under a matched command: every one the query spells out, in its order, then up
 * to the limit the suggested, the named and the rest; within each, a flag that turns off what the
 * query turns off comes first.
 */
export const attachFlags = (
  hit: CommandHit,
  flagHits: ReadonlyArray<FlagHit>,
  reading: QueryReading,
): ReadonlyArray<MatchedFlag> => {
  const classified = classify(hit, flagHits, reading).toSorted(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || Number(b.favoured) - Number(a.favoured),
  );
  const spelled = [...reading.spelled].flatMap((name) => {
    const flag = hit.indexed.entry.flags?.find((own) => own.name === name);
    if (flag === undefined) return [];
    const value =
      givenChoice(flag, reading) ?? classified.find((other) => other.flag === flag)?.value;
    return [{ flag, value }];
  });
  const rest = classified.filter(({ flag }) => !reading.spelled.has(flag.name));
  return [...spelled, ...rest]
    .slice(0, Math.max(FLAGS_PER_MATCH, spelled.length))
    .map(({ flag, value }) => (value === undefined ? { flag } : { flag, value }));
};
