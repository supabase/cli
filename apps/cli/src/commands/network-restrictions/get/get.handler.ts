import { Effect } from "effect";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  NetworkRestrictionsGetNetworkError,
  NetworkRestrictionsGetUnexpectedStatusError,
} from "../network-restrictions.errors.ts";
import type { NetworkRestrictionsGetFlags } from "./get.command.ts";

// Note the *semicolon* in the status template — `; received: ` (vs the colon
// used in the update/patch templates).
const mapGetError = mapHttpError({
  networkError: NetworkRestrictionsGetNetworkError,
  statusError: NetworkRestrictionsGetUnexpectedStatusError,
  networkMessage: (cause) => `failed to retrieve network restrictions: ${cause}`,
  statusMessage: (_status, body) => `failed to retrieve network restrictions; received: ${body}`,
});

export const networkRestrictionsGet = Effect.fn("network-restrictions.get")(function* (
  flags: NetworkRestrictionsGetFlags,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  const response = yield* ux.task(
    "Fetching network restrictions...",
    api.v1.getNetworkRestrictions({ ref }).pipe(Effect.catch(mapGetError)),
  );
  return {
    output: { ...response, message: "" as const },
    hookData: {
      v4: response.config.dbAllowedCidrs,
      v6: response.config.dbAllowedCidrsV6,
      applied: response.status === "applied",
    },
  };
});
