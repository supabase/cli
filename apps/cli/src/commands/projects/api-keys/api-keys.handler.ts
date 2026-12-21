import { Effect } from "effect";

import { maskSecretApiKeys } from "../../../command-internal/api-keys.format.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { getProjectApiKeys } from "../../../command-internal/get-api-keys.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { Output } from "../../../shared/output/output.service.ts";
import type { ProjectsApiKeysFlags } from "./api-keys.command.ts";

export const projectsApiKeys = Effect.fn("projects.api-keys")(function* (
  flags: ProjectsApiKeysFlags,
) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const output = yield* Output;
  const fetching =
    output.format === "text" ? yield* output.task("Fetching API keys...") : undefined;
  const keys = yield* getProjectApiKeys(ref, flags.reveal).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
  );
  yield* fetching?.clear ?? Effect.void;
  return {
    output: { keys: flags.reveal ? keys : maskSecretApiKeys(keys), message: "" as const },
  };
});
