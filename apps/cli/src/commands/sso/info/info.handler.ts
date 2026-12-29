import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { Effect } from "effect";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { buildInfoPayload } from "../sso.format.ts";
import type { SsoInfoFlags } from "./info.command.ts";

export const ssoInfo = Effect.fn("sso.info")(function* (flags: SsoInfoFlags) {
  const { projectHost } = yield* CommandSettings;
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  return {
    output: { ...buildInfoPayload(ref, projectHost), message: "" as const },
    hookData: { ref, projectHost },
  };
});
