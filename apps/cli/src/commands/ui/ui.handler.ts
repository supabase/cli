import { Effect, Option } from "effect";

import { readSavedLook, saveLook } from "../../command-internal/look-setting.ts";
import { activeLook } from "../../shared/output/look.ts";
import { Output } from "../../shared/output/output.service.ts";
import type { UiFlags } from "./ui.command.ts";

export const ui = Effect.fn("ui")(function* (flags: UiFlags) {
  const output = yield* Output;
  if (Option.isSome(flags.look)) {
    yield* saveLook(flags.look.value);
    yield* output.raw(`Saved the ${flags.look.value} terminal look.\n`);
    return;
  }
  const saved = Option.getOrElse(yield* readSavedLook(), () => "current");
  yield* output.raw(`Terminal look: ${activeLook()} (saved: ${saved}).\n`);
});
