import { Cause, Effect } from "effect";

/** Schema's sync decoders wrap a non-`SchemaError` defect in an Error whose `cause` holds the original. */
const originalDefect = (error: unknown): unknown =>
  error instanceof Error && Cause.isCause(error.cause) ? Cause.squash(error.cause) : error;

/** Runs a throwing function as an Effect: a throw matching `isFailure` fails typed, anything else is a defect. */
export const liftSync = <A, E>(
  run: () => A,
  isFailure: (error: unknown) => error is E,
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(run());
    } catch (error) {
      return isFailure(error) ? Effect.fail(error) : Effect.die(originalDefect(error));
    }
  });
