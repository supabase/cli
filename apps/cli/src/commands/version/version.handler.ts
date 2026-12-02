import { Effect, Option } from "effect";

import { OutputFlag } from "../../command-internal/global-flags.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { CLI_VERSION, PG_DELTA_VERSION } from "../../shared/cli/version.ts";
import { Output } from "../../shared/output/output.service.ts";
import type { VersionFlags } from "./version.command.ts";
import { VersionOutputFlagUnsupportedError } from "./version.errors.ts";

export const version = Effect.fn("version")(function* (_flags: VersionFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;

  if (Option.isSome(outputFlag)) {
    return yield* new VersionOutputFlagUnsupportedError({
      message: unsupportedOutputFlagMessage("version"),
    });
  }

  if (output.format !== "text") {
    yield* output.result({
      cli: CLI_VERSION,
      "pg-delta": PG_DELTA_VERSION,
    });
    return;
  }

  yield* output.raw(`cli: ${CLI_VERSION}\npg-delta: ${PG_DELTA_VERSION}\n`);
});
