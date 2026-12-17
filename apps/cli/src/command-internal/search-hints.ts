import { Context, Option } from "effect";
import { Command, Flag } from "effect/cli";

/**
 * Hand-written phrases that help the planned `supabase help search` find a command or flag.
 * Annotations only: help, completion and the docs spec never read them.
 */
export interface SearchHints {
  /** Short goals in a user's own words, each describing what they are trying to get done. */
  readonly intents: ReadonlyArray<string>;
  /** Synonyms and Postgres or Supabase terms that the help text lacks. */
  readonly keywords: ReadonlyArray<string>;
}

export interface SearchHintsInput {
  /** At least one, so a hint set always says what its command or flag is for. */
  readonly intents: readonly [string, ...ReadonlyArray<string>];
  readonly keywords?: ReadonlyArray<string>;
}

class SearchHintsAnnotation extends Context.Service<SearchHintsAnnotation, SearchHints>()(
  "supabase/SearchHintsAnnotation",
) {}

const toHints = (input: SearchHintsInput): SearchHints => ({
  intents: input.intents,
  keywords: input.keywords ?? [],
});

/** Joins several hint sets into one, dropping a repeated phrase and keeping the first spelling. */
export const mergeSearchHints = (
  first: SearchHintsInput,
  ...others: ReadonlyArray<SearchHintsInput>
): SearchHintsInput => {
  const sets = [first, ...others];
  const unique = (texts: ReadonlyArray<string>) => {
    const seen = new Set<string>();
    return texts.filter((text) => !seen.has(text.toLowerCase()) && seen.add(text.toLowerCase()));
  };
  const [head = first.intents[0], ...tail] = unique(sets.flatMap(({ intents }) => intents));
  return {
    intents: [head, ...tail],
    keywords: unique(sets.flatMap(({ keywords = [] }) => keywords)),
  };
};

/** Attaches search hints to a command or group. */
export const withSearchHints = (input: SearchHintsInput) =>
  Command.annotate(SearchHintsAnnotation, toHints(input));

/** Attaches search hints to a flag whose name and description hide what it does. */
export const withFlagSearchHints = (input: SearchHintsInput) =>
  Flag.annotate(SearchHintsAnnotation, toHints(input));

/** Reads the hints from a command's or a flag's annotations. */
export const readSearchHints = (annotations: Context.Context<never>): Option.Option<SearchHints> =>
  Context.getOption(annotations, SearchHintsAnnotation);
