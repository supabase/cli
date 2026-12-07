import { Effect, Runtime } from "effect";
import { Output } from "./output.service.ts";
import { ProcessControl } from "../runtime/process-control.service.ts";
import { ignoreStdoutClosed } from "./errors.ts";
import { normalizeCliError } from "./normalize-error.ts";
import { agentDetected } from "../../command-internal/agent-mode.ts";
import {
  emitAgentSignupHint,
  isMissingLoginError,
} from "../../command-internal/agent-signup-hint.ts";

export const withJsonErrorHandling = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | void, E, R | Output | ProcessControl> =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const output = yield* Output;
        const processControl = yield* ProcessControl;
        if (isMissingLoginError(error) && (yield* agentDetected)) {
          yield* ignoreStdoutClosed(emitAgentSignupHint({ error }));
        }
        if (output.format === "text") return yield* Effect.fail(error);
        // `Runtime.getErrorExitCode` defaults to 1 unless the error opts in via
        // `[Runtime.errorExitCode]`, so a typed error's custom exit code still
        // reaches the user under json/stream-json, matching the text-mode path.
        yield* processControl.setExitCode(Runtime.getErrorExitCode(error));
        yield* ignoreStdoutClosed(output.fail(normalizeCliError(error)));
      }),
    ),
  );
