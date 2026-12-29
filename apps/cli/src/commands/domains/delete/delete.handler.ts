import { CommandUX } from "../../../command-internal/command-executor.ts";
import { deleteMessage } from "../domains.delivery.ts";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { mapDomainsHttpError } from "../domains.errors.ts";
import type { DomainsDeleteFlags } from "./delete.command.ts";

const mapDeleteError = mapDomainsHttpError("delete");

export const domainsDelete = Effect.fn("domains.delete")(function* (
  _flags: DomainsDeleteFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  yield* ux.requireHostedMutationConsent({ action: "Delete the custom hostname config" });
  yield* ux
    .task("Deleting custom hostname config...", api.v1.deleteHostnameConfig({ ref }))
    .pipe(Effect.catch(mapDeleteError));
  return { output: { message: deleteMessage } } as const;
});
