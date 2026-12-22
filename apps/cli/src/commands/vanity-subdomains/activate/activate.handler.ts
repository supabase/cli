import { Effect, Option } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  DesiredSubdomainRequiredError,
  VanitySubdomainsActivateNetworkError,
  VanitySubdomainsActivateUnexpectedStatusError,
} from "../vanity-subdomains.errors.ts";
import type { VanitySubdomainsActivateFlags } from "./activate.command.ts";

const mapActivateError = mapHttpError({
  networkError: VanitySubdomainsActivateNetworkError,
  statusError: VanitySubdomainsActivateUnexpectedStatusError,
  networkMessage: (cause) => `failed activate vanity subdomain: ${cause}`,
  statusMessage: (status, body) => `unexpected activate vanity subdomain status ${status}: ${body}`,
});

export const vanitySubdomainsActivate = Effect.fn("vanity-subdomains.activate")(function* (
  flags: VanitySubdomainsActivateFlags,
) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  if (Option.isNone(flags.desiredSubdomain)) {
    return yield* new DesiredSubdomainRequiredError({
      message: `required flag(s) "desired-subdomain" not set`,
    });
  }
  const desiredSubdomain = flags.desiredSubdomain.value;
  const ux = yield* CommandUX;
  yield* ux.requireHostedMutationConsent({
    action: `Activate vanity subdomain ${desiredSubdomain}`,
    details: ["Auth services stop working on the project's default hostname."],
  });
  const api = yield* CommandPlatformApi;
  const response = yield* ux
    .task(
      "Activating vanity subdomain...",
      api.v1.activateVanitySubdomainConfig({ ref, vanity_subdomain: desiredSubdomain }),
    )
    .pipe(Effect.catch(mapActivateError));
  return { output: { ...response, message: "" } } as const;
});
