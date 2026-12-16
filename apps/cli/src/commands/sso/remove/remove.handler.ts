import type { SupabaseApiError } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { requireHostedMutationConsent } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
} from "../../../command-internal/struct-output.encoders.ts";
import { SSO_PROVIDER_RESPONSE_SHAPE } from "../sso.response-shape.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import {
  SsoRemoveNetworkError,
  SsoRemoveNotFoundError,
  SsoRemoveUnexpectedStatusError,
  SsoTomlEncodeError,
} from "../sso.errors.ts";
import { quoteSsoString, removedProviderView, validateUuid } from "../sso.format.ts";
import { warnIfProjectUnhealthy } from "../sso.request-policy.ts";
import type { SsoRemoveFlags } from "./remove.command.ts";
import { CommandTarget } from "../../../shared/output/command-target.service.ts";

const mapStatusOrNetwork = mapHttpError({
  networkError: SsoRemoveNetworkError,
  statusError: SsoRemoveUnexpectedStatusError,
  networkMessage: (cause) => `failed to remove sso provider: ${cause}`,
  statusMessage: (_status, body) => `Unexpected error removing identity provider: ${body}`,
});

const handleRemoveError = (providerId: string, cause: SupabaseApiError) =>
  mapStatusOrNetwork(cause).pipe(
    Effect.catchTag("SsoRemoveUnexpectedStatusError", (mapped) =>
      Effect.gen(function* () {
        if (mapped.status === 404) {
          return yield* new SsoRemoveNotFoundError({
            message: `An identity provider with ID ${quoteSsoString(providerId)} could not be found.`,
          });
        }
        return yield* mapped;
      }),
    ),
  );

export const ssoRemove = Effect.fn("sso.remove")(function* (flags: SsoRemoveFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  yield* Effect.gen(function* () {
    const providerId = yield* Effect.fromResult(validateUuid(flags.providerId));

    yield* CommandTarget.use((target) => target.holdAsParent);
    const ref = yield* resolveProjectTarget(flags);

    yield* Effect.gen(function* () {
      yield* CommandTarget.use((target) =>
        target.announceSubject({ name: "SSO provider", id: providerId }),
      );
      yield* requireHostedMutationConsent({ action: `Remove SSO provider ${providerId}` });

      const removing =
        output.format === "text" ? yield* output.task("Removing SSO provider...") : undefined;
      const response = yield* api.v1.deleteASsoProvider({ ref, provider_id: providerId }).pipe(
        Effect.tapError(() => removing?.fail() ?? Effect.void),
        Effect.tapError((cause) => warnIfProjectUnhealthy(ref, cause)),
        Effect.catch((cause) => handleRemoveError(providerId, cause)),
      );
      yield* removing?.clear ?? Effect.void;

      const outputFlagFormat = Option.getOrUndefined(outputFlag);

      if (outputFlagFormat === "json") {
        yield* output.raw(encodeSortedJson(response));
        return;
      }
      if (outputFlagFormat === "yaml") {
        yield* output.raw(encodeStructYaml(response, SSO_PROVIDER_RESPONSE_SHAPE));
        return;
      }
      if (outputFlagFormat === "toml") {
        // TOML encode failure wrapping — same pattern as list/show.
        const toml = yield* Effect.try({
          try: () => encodeStructToml(response, SSO_PROVIDER_RESPONSE_SHAPE),
          catch: (cause) =>
            new SsoTomlEncodeError({
              message: `failed to output toml: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
        yield* output.raw(toml);
        return;
      }
      if (outputFlagFormat === "env") {
        return;
      }

      if (output.format === "json" || output.format === "stream-json") {
        yield* output.success("", { ...response });
        return;
      }

      yield* output.raw(removedProviderView(response, providerId, ref));
    }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
