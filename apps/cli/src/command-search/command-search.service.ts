import type { Effect } from "effect";
import { Context } from "effect";

import type { SearchOutcome } from "./engine/engine.ts";
import type { ActiveSelection } from "./surface/surface.schema.ts";

export interface CommandSearchOptions {
  readonly limit: number;
  /** The backend the user is on, so a match agrees with the `--help` that follows it. */
  readonly selection: ActiveSelection;
}

export interface CommandSearchShape {
  readonly search: (query: string, options: CommandSearchOptions) => Effect.Effect<SearchOutcome>;
}

export class CommandSearch extends Context.Service<CommandSearch, CommandSearchShape>()(
  "supabase/CommandSearch",
) {}
