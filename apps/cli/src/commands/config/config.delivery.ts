import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { OutputFlagPolicy } from "../../command-internal/output-flag-policy.ts";
import { Effect, Layer, Schema } from "effect";
import type { ResultReadyContext } from "../../command-internal/command-executor.ts";

// Let each handler reject every -o value with its own error, including table.
export const configFlagValidation = Layer.succeed(OutputFlagPolicy, {
  accepts: GLOBAL_OUTPUT_FORMATS,
});

// Preserve the insertion order of each v3 payload, including the trailing message.
export const configOutput = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) => typeof value["message"] === "string"),
);

export function configResult(
  message: string,
  payload: Readonly<Record<string, unknown>>,
  hookData: {
    readonly text?: () => string;
    readonly diagnostic?: () => string;
    readonly afterText?: Effect.Effect<void>;
  } = {},
) {
  return { output: { ...payload, message }, hookData };
}

export const configHooks = {
  onResultReady: Effect.fnUntraced(function* (
    { hookData }: ReturnType<typeof configResult>,
    { ux }: ResultReadyContext,
  ) {
    if (hookData.text) yield* ux.writeStdout(hookData.text);
    if (hookData.diagnostic) {
      yield* ux.writeStderr(hookData.diagnostic(), { suppressInMachineMode: true });
    }
    if (hookData.afterText) yield* hookData.afterText;
  }),
};
