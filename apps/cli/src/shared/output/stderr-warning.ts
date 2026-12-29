import { Effect } from "effect";

import { yellow } from "../../command-internal/colors.ts";
import { Output } from "./output.service.ts";

/** Prints a warning on stderr in every output format, since stdout may carry the payload. */
export const warnOnStderr = Effect.fnUntraced(function* (message: string) {
  const output = yield* Output;
  yield* output.raw(`${yellow(`Warning: ${message}`)}\n`, "stderr");
});
