import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import type { SupabaseApiError } from "@supabase/api/effect";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SsoShowNetworkError,
  SsoShowNotFoundError,
  SsoShowUnexpectedStatusError,
} from "../sso.errors.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { quoteSsoString, validateUuid } from "../sso.format.ts";
import { ssoReadRequestOptions, warnIfProjectUnhealthy } from "../sso.request-policy.ts";
import type { SsoShowFlags } from "./show.command.ts";

const mapStatusOrNetwork = mapHttpError({
  networkError: SsoShowNetworkError,
  statusError: SsoShowUnexpectedStatusError,
  networkMessage: (cause) => `failed to get sso provider: ${cause}`,
  statusMessage: (_status, body) => `Unexpected error fetching identity provider: ${body}`,
});

const handleShowError = (providerId: string, cause: SupabaseApiError) =>
  mapStatusOrNetwork(cause).pipe(
    Effect.catchTag("SsoShowUnexpectedStatusError", (mapped) =>
      Effect.gen(function* () {
        if (mapped.status === 404) {
          return yield* new SsoShowNotFoundError({
            message: `An identity provider with ID ${quoteSsoString(providerId)} could not be found.`,
          });
        }
        return yield* mapped;
      }),
    ),
  );

export const ssoShow = Effect.fn("sso.show")(function* (flags: SsoShowFlags) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const project = yield* CommandProject;
  const { projectHost } = yield* CommandSettings;

  const providerId = yield* Effect.fromResult(validateUuid(flags.providerId));

  const ref = yield* resolveProjectTarget(flags);

  yield* project.register(ref);
  const response = yield* ux
    .task(
      "Fetching SSO provider...",
      api.v1.getASsoProvider({ ref, provider_id: providerId }, yield* ssoReadRequestOptions),
    )
    .pipe(
      Effect.tapError((cause) => warnIfProjectUnhealthy(ref, cause)),
      Effect.catch((cause) => handleShowError(providerId, cause)),
    );

  return { payload: response, provider: response, ref, projectHost, metadata: flags.metadata };
});
