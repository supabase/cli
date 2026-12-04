import { Effect } from "effect";

import { Output } from "../shared/output/output.service.ts";

/** Text mode writes to stderr so piped stdout stays clean; other formats use `output.info`. */
export const emitNudge = Effect.fnUntraced(function* (message: string) {
  const output = yield* Output;
  if (output.format === "text") return yield* output.raw(`${message}\n`, "stderr");
  return yield* output.info(message);
});
