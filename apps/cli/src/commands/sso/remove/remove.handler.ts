import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import type { SupabaseApiError } from "@supabase/api/effect";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SsoRemoveNetworkError,
  SsoRemoveNotFoundError,
  SsoRemoveUnexpectedStatusError,
} from "../sso.errors.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { quoteSsoString, validateUuid } from "../sso.format.ts";
import { warnIfProjectUnhealthy } from "../sso.request-policy.ts";
import type { SsoRemoveFlags } from "./remove.command.ts";

const mapStatusOrNetwork = mapHttpError({
  networkError: SsoRemoveNetworkError,
  statusError: SsoRemoveUnexpectedStatusError,
  networkMessage: (cause) => `failed to remove sso provider: ${cause}`,
  statusMessage: (_status, body) => `Unexpected error removing identity provider: ${body}`,
});

const handleRemoveError = (providerId: string, cause: SupabaseApiError) =>
  mapStatusOrNetwork(cause).pipe(
    Effect.catchTag("SsoRemoveUnexpectedStatusError", (mapped) =>
      Effect.gen(function* () {
        if (mapped.status === 404) {
          return yield* new SsoRemoveNotFoundError({
            message: `An identity provider with ID ${quoteSsoString(providerId)} could not be found.`,
          });
        }
        return yield* mapped;
      }),
    ),
  );

export const ssoRemove = Effect.fn("sso.remove")(function* (flags: SsoRemoveFlags) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const project = yield* CommandProject;
  const { projectHost } = yield* CommandSettings;

  const providerId = yield* Effect.fromResult(validateUuid(flags.providerId));

  const ref = yield* resolveProjectTarget(flags);

  yield* project.register(ref);
  yield* ux.requireHostedMutationConsent({ action: `Remove SSO provider ${providerId}` });

  const response = yield* ux
    .task("Removing SSO provider...", api.v1.deleteASsoProvider({ ref, provider_id: providerId }))
    .pipe(
      Effect.tapError((cause) => warnIfProjectUnhealthy(ref, cause)),
      Effect.catch((cause) => handleRemoveError(providerId, cause)),
    );

  return { payload: response, provider: response, ref, projectHost };
});
