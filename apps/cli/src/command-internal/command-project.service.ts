import { Context, type Effect } from "effect";

/** Registers a project discovered inside a handler for cache completion. */
export class CommandProject extends Context.Service<
  CommandProject,
  {
    readonly register: (ref: string) => Effect.Effect<void>;
  }
>()("supabase/CommandProject") {}
