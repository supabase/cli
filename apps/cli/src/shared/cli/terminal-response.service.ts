import { type Cause, Context, Effect } from "effect";

export const TerminalResponse = Context.Reference<{
  readonly reportFailure: (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  readonly markAttempt: Effect.Effect<void>;
  readonly markStreamAttempt: Effect.Effect<void>;
  readonly markWriterDefect: Effect.Effect<void>;
}>("supabase/TerminalResponse", {
  defaultValue: () => ({
    reportFailure: () => Effect.void,
    markAttempt: Effect.void,
    markStreamAttempt: Effect.void,
    markWriterDefect: Effect.void,
  }),
});
