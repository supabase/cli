import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { SsoListNetworkError, SsoListUnexpectedStatusError } from "../sso.errors.ts";
import { ssoReadRequestOptions, warnIfProjectUnhealthy } from "../sso.request-policy.ts";
import type { SsoListFlags } from "./list.command.ts";

const mapStatusOrNetwork = mapHttpError({
  networkError: SsoListNetworkError,
  statusError: SsoListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list sso providers: ${cause}`,
  statusMessage: (_status, body) => `unexpected error listing identity providers: ${body}`,
});

export const ssoList = Effect.fn("sso.list")(function* (flags: SsoListFlags) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const project = yield* CommandProject;

  const ref = yield* resolveProjectTarget(flags);

  yield* project.register(ref);
  const response = yield* ux
    .task(
      "Fetching SSO providers...",
      api.v1.listAllSsoProvider({ ref }, yield* ssoReadRequestOptions),
    )
    .pipe(
      Effect.tapError((cause) => warnIfProjectUnhealthy(ref, cause)),
      Effect.catch(mapStatusOrNetwork),
    );

  return response.items;
});
