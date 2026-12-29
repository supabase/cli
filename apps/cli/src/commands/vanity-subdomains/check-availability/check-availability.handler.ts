import { Effect, Option } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  DesiredSubdomainRequiredError,
  VanitySubdomainsCheckNetworkError,
  VanitySubdomainsCheckUnexpectedStatusError,
} from "../vanity-subdomains.errors.ts";
import type { VanitySubdomainsCheckAvailabilityFlags } from "./check-availability.command.ts";

const mapCheckError = mapHttpError({
  networkError: VanitySubdomainsCheckNetworkError,
  statusError: VanitySubdomainsCheckUnexpectedStatusError,
  networkMessage: (cause) => `failed to check vanity subdomain: ${cause}`,
  statusMessage: (status, body) => `unexpected check vanity subdomain status ${status}: ${body}`,
});

export const vanitySubdomainsCheckAvailability = Effect.fn("vanity-subdomains.check-availability")(
  function* (flags: VanitySubdomainsCheckAvailabilityFlags) {
    const ref = yield* resolveProjectTarget(flags);
    yield* CommandProject.use((project) => project.register(ref));
    if (Option.isNone(flags.desiredSubdomain)) {
      return yield* new DesiredSubdomainRequiredError({
        message: `required flag(s) "desired-subdomain" not set`,
      });
    }
    const desiredSubdomain = flags.desiredSubdomain.value;
    const api = yield* CommandPlatformApi;
    const ux = yield* CommandUX;
    const response = yield* ux
      .task(
        "Checking vanity subdomain availability...",
        api.v1.checkVanitySubdomainAvailability({ ref, vanity_subdomain: desiredSubdomain }),
      )
      .pipe(Effect.catch(mapCheckError));
    return { output: { ...response, message: "" }, hookData: { desiredSubdomain } } as const;
  },
);
