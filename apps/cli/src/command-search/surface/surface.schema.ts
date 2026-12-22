import { Schema } from "effect";
import type { ExperimentalFeature } from "../../shared/config/experimental-feature.ts";

/** Search hints as the surface carries them: the command annotation's two lists, nothing else. */
export const SearchHintSet = Schema.Struct({
  intents: Schema.Array(Schema.String),
  keywords: Schema.Array(Schema.String),
});

export interface SearchHintSet extends Schema.Schema.Type<typeof SearchHintSet> {}

export const SearchFlag = Schema.Struct({
  name: Schema.String,
  aliases: Schema.optionalKey(Schema.Array(Schema.String)),
  description: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  hints: Schema.optionalKey(SearchHintSet),
});

export interface SearchFlag extends Schema.Schema.Type<typeof SearchFlag> {}

/** Listed here so this module stays free of command code; the check below fails to compile when a feature is missing. */
const gateFeatures = [
  "stack",
  "compute",
  "environments",
  "traces",
  "warehouse",
] as const satisfies ReadonlyArray<ExperimentalFeature>;
const _allGateFeaturesListed: Exclude<
  ExperimentalFeature,
  (typeof gateFeatures)[number]
> extends never
  ? true
  : never = true;

const SearchGateFeature = Schema.Literals(gateFeatures);

/**
 * How to turn an opt-in feature on, in the wording the opt-in error advice uses. `enable` is the
 * default-config fallback (the JSONC file, no shell overrides): a consumer that knows the user's config
 * file calls `experimentalOptInAdvice` with `feature` instead.
 */
export const SearchGateAdvice = Schema.Struct({
  feature: SearchGateFeature,
  enable: Schema.String,
});

export interface SearchGateAdvice extends Schema.Schema.Type<typeof SearchGateAdvice> {}

const SearchImpactLevel = Schema.Literals(["read", "write", "destructive"]);

/** What running the entry does to state, as the command declares it; the first condition whose flag is set applies. */
const SearchImpact = Schema.Struct({
  default: SearchImpactLevel,
  when: Schema.optionalKey(
    Schema.Array(Schema.Struct({ flag: Schema.String, impact: SearchImpactLevel })),
  ),
});

const SearchTargetGroup = Schema.Literals(["local-only", "account", "hosted", "selectable"]);

/**
 * Which backend selection's `--help` shows the entry: `all` when every selection shows it the same.
 * A path whose variants differ, or that exists in one selection only, has one entry per selection,
 * so a reader keeps the entries whose selection is `all` or the active one and never keys on it.
 * What the stack gate adds is always `all`: the gate, not the selection, says when it applies.
 */
export const SearchSelection = Schema.Literals(["all", "legacy", "stack"]);

export type SearchSelection = typeof SearchSelection.Type;

export type ActiveSelection = Exclude<SearchSelection, "all">;

/** Every optional list and object below is left out when empty, to keep the committed data small. */
export const SearchEntry = Schema.Struct({
  path: Schema.Array(Schema.String),
  /** Whether a user can run the path itself: a leaf, or a group with an optional subcommand. */
  runnable: Schema.Boolean,
  hasSubcommands: Schema.Boolean,
  summary: Schema.String,
  description: Schema.optionalKey(Schema.String),
  examples: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ command: Schema.String, description: Schema.optionalKey(Schema.String) }),
    ),
  ),
  arguments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: Schema.String, description: Schema.optionalKey(Schema.String) }),
    ),
  ),
  flags: Schema.optionalKey(Schema.Array(SearchFlag)),
  target: Schema.optionalKey(SearchTargetGroup),
  /** Left out for a group that only holds subcommands. */
  impact: Schema.optionalKey(SearchImpact),
  stability: Schema.Literals(["stable", "experimental"]),
  /** The opt-in feature that adds the entry to the command tree; the shard lists how to enable it. */
  gate: Schema.optionalKey(SearchGateFeature),
  selection: SearchSelection,
  api: Schema.optionalKey(Schema.Struct({ operationId: Schema.String })),
  hints: SearchHintSet,
});

export interface SearchEntry extends Schema.Schema.Type<typeof SearchEntry> {}

/** All entries of one top-level command, as committed in `contract/surface/<noun>.json`. */
export const SearchSurfaceShard = Schema.Struct({
  formatVersion: Schema.Literal(1),
  noun: Schema.String,
  category: Schema.optionalKey(Schema.String),
  gates: Schema.optionalKey(Schema.Array(SearchGateAdvice)),
  entries: Schema.Array(SearchEntry),
});

export interface SearchSurfaceShard extends Schema.Schema.Type<typeof SearchSurfaceShard> {}

export const SearchSurfaceShardJson = Schema.fromJsonString(SearchSurfaceShard, { space: 2 });
