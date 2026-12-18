import { Effect, Layer } from "effect";

import { textOutputLayer } from "../shared/output/output.layer.ts";
import { Output } from "../shared/output/output.service.ts";

/**
 * Wrapper over the shared text output layer for the machine-format flag (`-o
 * json|yaml|toml|env|csv`) that suppresses the transient progress UI (`task`/`progress`),
 * since a live spinner would write ANSI escapes to stdout and corrupt the machine payload the
 * handler writes via `output.raw`. For the same reason `info`/`warn`/`error` go to stderr, as in
 * the JSON layer. Everything else delegates to the text layer unchanged.
 */
export const quietProgressTextOutputLayer = Layer.effect(
  Output,
  Effect.gen(function* () {
    const base = yield* Output;
    const writeStderrLine = (message: string) => base.raw(`${message}\n`, "stderr");
    return Output.of({
      ...base,
      info: writeStderrLine,
      warn: writeStderrLine,
      error: writeStderrLine,
      task: () =>
        Effect.succeed({
          message: () => Effect.void,
          succeed: () => Effect.void,
          fail: () => Effect.void,
          info: () => Effect.void,
          cancel: () => Effect.void,
          clear: Effect.void,
        }),
      progress: () =>
        Effect.succeed({
          start: () => Effect.void,
          advance: () => Effect.void,
          message: () => Effect.void,
          stop: () => Effect.void,
        }),
    });
  }),
).pipe(Layer.provide(textOutputLayer));
