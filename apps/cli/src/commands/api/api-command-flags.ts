import { Option } from "effect";
import { Flag } from "effect/cli";

import { withFlagSearchHints, type SearchHintsInput } from "../../command-internal/search-hints.ts";
import type { ApiCommandFlag } from "./api-command.model.ts";

/** The value a generated flag parses to; `None` records that the flag was absent. */
export type ApiFlagValue = string | number | boolean | ReadonlyArray<string | number | boolean>;

const scalarFlag = (flag: ApiCommandFlag): Flag.Flag<string | number | boolean> => {
  if (flag.choices !== undefined && flag.choices.length > 0) {
    return Flag.Literals(flag.name, flag.choices);
  }
  switch (flag.type) {
    case "string":
      return Flag.String(flag.name);
    case "json":
      return Flag.String(flag.name).pipe(Flag.withMetavar("json"));
    case "boolean":
      return Flag.Boolean(flag.name);
  }
};

/** Where a generated flag's value lands in the request. */
export type ApiFlagLocation = "query" | "body";

const describedFlag = (flag: ApiCommandFlag, location: ApiFlagLocation): string => {
  const base = flag.description ?? `Set ${flag.name}.`;
  const description = flag.type === "json" ? `${base} Takes a JSON value.` : base;
  if (!flag.required) return description;
  return location === "body"
    ? `${description} Required unless the field is in --body or --file.`
    : `${description} Required.`;
};

/**
 * Builds a flag that keeps absence distinct from every value: `Flag.optional` is the outermost
 * wrapper, a repeatable flag needs at least one occurrence once present, and a boolean can be
 * given as `false`.
 */
export const apiFlag = (
  flag: ApiCommandFlag,
  location: ApiFlagLocation,
  searchHints?: SearchHintsInput,
): Flag.Flag<Option.Option<ApiFlagValue>> => {
  const described = scalarFlag(flag).pipe(Flag.withDescription(describedFlag(flag, location)));
  const shaped: Flag.Flag<ApiFlagValue> = flag.repeatable
    ? Flag.map(Flag.atLeast(described, 1), (values): ApiFlagValue => values)
    : Flag.map(described, (value): ApiFlagValue => value);
  const optional = Flag.optional(shaped);
  return searchHints === undefined ? optional : optional.pipe(withFlagSearchHints(searchHints));
};
