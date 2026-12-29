import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  VanitySubdomainsGetNetworkError,
  VanitySubdomainsGetUnexpectedStatusError,
} from "../vanity-subdomains.errors.ts";
import type { VanitySubdomainsGetFlags } from "./get.command.ts";

const mapGetError = mapHttpError({
  networkError: VanitySubdomainsGetNetworkError,
  statusError: VanitySubdomainsGetUnexpectedStatusError,
  networkMessage: (cause) => `failed to get vanity subdomain: ${cause}`,
  statusMessage: (status, body) => `unexpected vanity subdomain status ${status}: ${body}`,
});

export const vanitySubdomainsGet = Effect.fn("vanity-subdomains.get")(function* (
  flags: VanitySubdomainsGetFlags,
) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const response = yield* ux
    .task("Getting vanity subdomain...", api.v1.getVanitySubdomainConfig({ ref }))
    .pipe(Effect.catch(mapGetError));
  return { output: { ...response, message: "" } } as const;
});
