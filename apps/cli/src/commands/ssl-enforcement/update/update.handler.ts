import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SslEnforcementMutuallyExclusiveFlagsError,
  SslEnforcementNoEnableDisableFlagError,
  SslEnforcementUpdateNetworkError,
  SslEnforcementUpdateUnexpectedStatusError,
} from "../ssl-enforcement.errors.ts";
import type { SslEnforcementUpdateFlags } from "./update.command.ts";
// Preserve the lowercase `ssl` in the v3 network error message.
const mapUpdateError = mapHttpError({
  networkError: SslEnforcementUpdateNetworkError,
  statusError: SslEnforcementUpdateUnexpectedStatusError,
  networkMessage: (cause) => `failed to update ssl enforcement: ${cause}`,
  statusMessage: (status, body) => `unexpected update SSL status ${status}: ${body}`,
});
export const sslEnforcementUpdate = Effect.fn("ssl-enforcement.update")(function* (
  flags: SslEnforcementUpdateFlags,
) {
  if (flags.enableDbSslEnforcement && flags.disableDbSslEnforcement)
    return yield* new SslEnforcementMutuallyExclusiveFlagsError();
  if (!flags.enableDbSslEnforcement && !flags.disableDbSslEnforcement)
    return yield* new SslEnforcementNoEnableDisableFlagError();
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const ux = yield* CommandUX;
  yield* ux.requireHostedMutationConsent({
    action: flags.enableDbSslEnforcement
      ? "Enable SSL enforcement for database connections"
      : "Disable SSL enforcement for database connections",
  });
  const api = yield* CommandPlatformApi;
  const response = yield* ux
    .task(
      "Updating SSL enforcement config...",
      api.v1.updateSslEnforcementConfig({
        ref,
        requestedConfig: { database: flags.enableDbSslEnforcement },
      }),
    )
    .pipe(Effect.catch(mapUpdateError));
  return { output: { ...response, message: "" } } as const;
});
