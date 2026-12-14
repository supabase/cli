import { type Cause, Context, Effect, flow, Layer, Option } from "effect";
import { Command } from "effect/cli";
import { OutputFlag } from "./global-flags.ts";

export type UnsupportedOutputFlagError = Cause.YieldableError & { readonly _tag: string };

type OutputFlagRule =
  | { readonly accepts: ReadonlyArray<string> }
  | { readonly unsupported: () => UnsupportedOutputFlagError };

export class OutputFlagPolicy extends Context.Service<OutputFlagPolicy, OutputFlagRule>()(
  "supabase/OutputFlagPolicy",
) {}

/** Declare the command's policy without narrowing the shared parser's enum. */
export const withOutputFlagPolicy = (policy: OutputFlagRule) =>
  flow(
    Command.annotate(OutputFlagPolicy, policy),
    Command.provide(Layer.succeed(OutputFlagPolicy, policy), { local: true }),
  );

export const outputFlagValues = (command: Command.Command.Any) =>
  Option.map(Context.getOption(command.annotations, OutputFlagPolicy), (policy) =>
    "accepts" in policy ? policy.accepts : [],
  );

/** An unsupported flag is a command failure, delivered and recorded inside the executor. */
export const rejectUnsupportedOutputFlag = Effect.gen(function* () {
  const policy = yield* Effect.serviceOption(OutputFlagPolicy);
  if (Option.isNone(policy) || !("unsupported" in policy.value)) return;
  const flag = yield* Effect.serviceOption(OutputFlag);
  if (Option.isSome(flag) && Option.isSome(flag.value)) {
    return yield* policy.value.unsupported();
  }
});
