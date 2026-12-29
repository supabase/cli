import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SslEnforcementGetNetworkError,
  SslEnforcementGetUnexpectedStatusError,
} from "../ssl-enforcement.errors.ts";
import type { SslEnforcementGetFlags } from "./get.command.ts";

const mapGetError = mapHttpError({
  networkError: SslEnforcementGetNetworkError,
  statusError: SslEnforcementGetUnexpectedStatusError,
  networkMessage: (cause) => `failed to retrieve SSL enforcement config: ${cause}`,
  statusMessage: (status, body) => `unexpected SSL enforcement status ${status}: ${body}`,
});
export const sslEnforcementGet = Effect.fn("ssl-enforcement.get")(function* (
  flags: SslEnforcementGetFlags,
) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const response = yield* ux
    .task("Fetching SSL enforcement config...", api.v1.getSslEnforcementConfig({ ref }))
    .pipe(Effect.catch(mapGetError));
  return { output: { ...response, message: "" } } as const;
});
