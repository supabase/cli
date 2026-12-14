import { Data, Effect } from "effect";
import { Command } from "effect/cli";

import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { resolveExperimental } from "./global-flags.ts";
import { defineExperimentalAccess } from "./command-access-policy.ts";

/**
 * Gates access to experimental commands and their children. Must run before any
 * mutual-exclusivity check, `withCommandTelemetry`, or telemetry/linked-project file write.
 * A closed gate must produce none of those side effects. The message text and
 * the `SUPABASE_EXPERIMENTAL` env fallback (see {@link resolveExperimental}) are established
 * behavior and must not change casually.
 */
export class ExperimentalRequiredError extends Data.TaggedError("ExperimentalRequiredError")<{
  readonly message: string;
}> {
  constructor() {
    super({ message: "must set the --experimental flag to run this command" });
  }

  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/** Fails with {@link ExperimentalRequiredError} unless experimental is enabled. */
const requiredAccess = defineExperimentalAccess({
  experimental: "required",
  check: Effect.gen(function* () {
    if (yield* resolveExperimental) return;
    return yield* new ExperimentalRequiredError();
  }),
});

export const requiredExperimentalAccess = {
  ...requiredAccess,
  // Install immediately after the handler so denial skips its execution and accounting.
  enforce: <Name extends string, Input, ContextInput, E, R>(
    command: Command.Command<Name, Input, ContextInput, E, R>,
  ) => command.pipe(Command.provideEffectDiscard(requiredAccess.check), requiredAccess.annotate),
};

/**
 * Flag-conditional experimental check for commands that stay stable; the pairing test rejects it
 * in unannotated commands outside its allowlist.
 */
export const requireExperimental = requiredExperimentalAccess.check;
