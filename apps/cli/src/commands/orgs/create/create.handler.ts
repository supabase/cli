import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { OrgsCreateNetworkError, OrgsCreateUnexpectedStatusError } from "../orgs.errors.ts";
import type { OrgsCreateFlags } from "./create.command.ts";

const mapCreateError = mapHttpError({
  networkError: OrgsCreateNetworkError,
  statusError: OrgsCreateUnexpectedStatusError,
  networkMessage: (cause) => `failed to create organization: ${cause}`,
  statusMessage: (status, body) => `unexpected create organization status ${status}: ${body}`,
});

export const orgsCreate = Effect.fn("orgs.create")(function* (flags: OrgsCreateFlags) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  yield* ux.requireHostedMutationConsent({ action: `Create organization "${flags.name}"` });
  const created = yield* ux.task(
    "Creating organization...",
    api.v1.createAnOrganization({ name: flags.name }).pipe(Effect.catch(mapCreateError)),
  );
  return { output: { ...created, message: "Created organization" as const }, hookData: created };
});
