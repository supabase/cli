import { CommandUX } from "../../../command-internal/command-executor.ts";
import { hostnameResult } from "../domains.delivery.ts";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { mapDomainsHttpError } from "../domains.errors.ts";
import type { DomainsActivateFlags } from "./activate.command.ts";

const mapActivateError = mapDomainsHttpError("activate");

export const domainsActivate = Effect.fn("domains.activate")(function* (
  _flags: DomainsActivateFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  yield* ux.requireHostedMutationConsent({
    action: "Activate the custom hostname",
    details: ["Third-party auth providers stop working on the Supabase-provisioned subdomain."],
  });
  const response = yield* ux
    .task("Activating custom hostname...", api.v1.activateCustomHostname({ ref }))
    .pipe(Effect.catch(mapActivateError));
  return yield* hostnameResult(response);
});
