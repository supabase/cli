import { CommandUX } from "../../../command-internal/command-executor.ts";
import { hostnameResult } from "../domains.delivery.ts";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { mapDomainsHttpError } from "../domains.errors.ts";
import type { DomainsReverifyFlags } from "./reverify.command.ts";

const mapReverifyError = mapDomainsHttpError("re-verify");

export const domainsReverify = Effect.fn("domains.reverify")(function* (
  _flags: DomainsReverifyFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const response = yield* ux
    .task("Re-verifying custom hostname...", api.v1.verifyDnsConfig({ ref }))
    .pipe(Effect.catch(mapReverifyError));
  return yield* hostnameResult(response);
});
