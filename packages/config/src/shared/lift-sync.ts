import { Effect } from "effect";

/** Runs a throwing function as an Effect: a throw matching `isFailure` fails typed, anything else is a defect. */
export const liftSync = <A, E>(
  run: () => A,
  isFailure: (error: unknown) => error is E,
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(run());
    } catch (error) {
      return isFailure(error) ? Effect.fail(error) : Effect.die(error);
    }
  });
