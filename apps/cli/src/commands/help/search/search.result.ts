import { Schema } from "effect";

const HelpSearchFlag = Schema.Struct({
  name: Schema.String,
  summary: Schema.String,
  /** The choice the task words asked for, as the flag accepts it. */
  value: Schema.optionalKey(Schema.String),
});

const HelpSearchAvailability = Schema.Struct({
  enabled: Schema.Boolean,
  /** The opt-in setting that adds the command, or null when nothing gates it. */
  requires: Schema.NullOr(Schema.String),
  /** How to turn that setting on, or null when the command is already enabled. */
  enable: Schema.NullOr(Schema.String),
});

/** What running the command does to state: `read`, `write` or `destructive`. */
const HelpSearchEffect = Schema.Literals(["read", "write", "destructive"]);

const HelpSearchMatch = Schema.Struct({
  path: Schema.Array(Schema.String),
  command: Schema.String,
  summary: Schema.String,
  runnable: Schema.Boolean,
  target: Schema.NullOr(Schema.Literals(["local-only", "account", "hosted", "selectable"])),
  /** The command's declared impact, raised by any suggested flag that raises it, or null for a group. */
  effect: Schema.NullOr(HelpSearchEffect),
  stability: Schema.Literals(["stable", "experimental"]),
  availability: HelpSearchAvailability,
  flags: Schema.Array(HelpSearchFlag),
});

/** What `supabase help search` returns in every output mode; it stays open to new fields. */
export const HelpSearchResult = Schema.Struct({
  matches: Schema.Array(HelpSearchMatch),
  confident: Schema.Boolean,
});

export interface HelpSearchResult extends Schema.Schema.Type<typeof HelpSearchResult> {}

export type HelpSearchMatch = HelpSearchResult["matches"][number];
