import { Effect } from "effect";

import { CommandProject } from "../../command-internal/command-executor.ts";
import { resolveTarget } from "../../command-internal/target/resolve-target.ts";
import type { TargetFlagValues } from "../../command-internal/target/target-flags.ts";

export const resolveMigrationTarget = Effect.fnUntraced(function* (flags: TargetFlagValues) {
  const target = yield* resolveTarget(flags);
  if (target.kind === "linked") {
    const project = yield* CommandProject;
    yield* project.register(target.ref);
  }
  return target;
});
