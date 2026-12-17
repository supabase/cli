import { Context, Effect } from "effect";

/**
 * Receives each named sub-step a service's `prepare` enters (artifact pin, download, extract,
 * cache sweep, container image), so a preparation that stalls can say where. Outside a service
 * launch nothing listens.
 */
export const PrepareStepReporter = Context.Reference<(step: string) => Effect.Effect<void>>(
  "@supabase/stack/PrepareStepReporter",
  { defaultValue: () => () => Effect.void },
);

/** Records that the current preparation has entered `step`. */
export const enterPrepareStep = Effect.fnUntraced(function* (step: string) {
  const report = yield* PrepareStepReporter;
  yield* report(step);
});
