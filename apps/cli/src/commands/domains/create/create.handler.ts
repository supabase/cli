import { CommandUX } from "../../../command-internal/command-executor.ts";
import { hostnameResult } from "../domains.delivery.ts";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { verifyCname } from "../domains.cname.ts";
import { mapDomainsHttpError } from "../domains.errors.ts";
import type { DomainsCreateFlags } from "./create.command.ts";

const mapCreateError = mapDomainsHttpError("create");

export const domainsCreate = Effect.fn("domains.create")(function* (
  flags: DomainsCreateFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  yield* verifyCname({
    httpClient: yield* HttpClient.HttpClient,
    projectHost: (yield* CommandSettings).projectHost,
    ref,
    customHostname: flags.customHostname,
  });
  yield* ux.requireHostedMutationConsent({
    action: `Create custom hostname ${flags.customHostname}`,
  });
  const response = yield* ux
    .task(
      "Creating custom hostname...",
      api.v1.updateHostnameConfig({ ref, custom_hostname: flags.customHostname }),
    )
    .pipe(Effect.catch(mapCreateError));
  return yield* hostnameResult(response);
});
