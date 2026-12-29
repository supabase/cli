import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  VanitySubdomainsDeleteNetworkError,
  VanitySubdomainsDeleteUnexpectedStatusError,
} from "../vanity-subdomains.errors.ts";
import type { VanitySubdomainsDeleteFlags } from "./delete.command.ts";

const mapDeleteError = mapHttpError({
  networkError: VanitySubdomainsDeleteNetworkError,
  statusError: VanitySubdomainsDeleteUnexpectedStatusError,
  networkMessage: (cause) => `failed to delete vanity subdomain: ${cause}`,
  statusMessage: (status, body) => `unexpected delete vanity subdomain status ${status}: ${body}`,
});

export const vanitySubdomainsDelete = Effect.fn("vanity-subdomains.delete")(function* (
  flags: VanitySubdomainsDeleteFlags,
) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const ux = yield* CommandUX;
  yield* ux.requireHostedMutationConsent({
    action: "Delete the vanity subdomain",
    details: ["Routing reverts to the project ref hostname."],
  });
  const api = yield* CommandPlatformApi;
  yield* ux
    .task("Deleting vanity subdomain...", api.v1.deactivateVanitySubdomainConfig({ ref }))
    .pipe(Effect.catch(mapDeleteError));
  return { output: { message: "Deleted vanity subdomain successfully." } } as const;
});
