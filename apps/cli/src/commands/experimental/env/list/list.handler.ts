import { Effect } from "effect";

import { CommandUX } from "../../../../command-internal/command-executor.ts";
import { fetchEnvironmentEntries } from "../env-entries.ts";
import type { EnvListFlags } from "./list.command.ts";

export const envList = Effect.fn("env.list")(function* (flags: EnvListFlags, ref: string) {
  const ux = yield* CommandUX;
  const { environment } = flags;
  yield* Effect.annotateCurrentSpan("env.environment", environment);
  const entries = yield* ux.task(
    "Listing secrets and variables...",
    fetchEnvironmentEntries({ ref, environment }),
  );
  return { output: { project_ref: ref, environment, entries } };
});
