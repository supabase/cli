import { CommandUX } from "../../../command-internal/command-executor.ts";
import { hostnameResult } from "../domains.delivery.ts";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { mapDomainsHttpError } from "../domains.errors.ts";
import type { DomainsGetFlags } from "./get.command.ts";

const mapGetError = mapDomainsHttpError("get");

export const domainsGet = Effect.fn("domains.get")(function* (
  _flags: DomainsGetFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const response = yield* ux
    .task("Fetching custom hostname config...", api.v1.getHostnameConfig({ ref }))
    .pipe(Effect.catch(mapGetError));
  return yield* hostnameResult(response);
});
