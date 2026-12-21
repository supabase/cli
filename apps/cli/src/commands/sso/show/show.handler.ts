import type { SupabaseApiError } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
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
  SsoShowEnvNotSupportedError,
  SsoShowNetworkError,
  SsoShowNotFoundError,
  SsoShowUnexpectedStatusError,
  SsoTomlEncodeError,
} from "../sso.errors.ts";
import { quoteSsoString, renderSingleProvider, validateUuid } from "../sso.format.ts";
import { ssoReadRequestOptions, warnIfProjectUnhealthy } from "../sso.request-policy.ts";
import type { SsoShowFlags } from "./show.command.ts";

const mapStatusOrNetwork = mapHttpError({
  networkError: SsoShowNetworkError,
  statusError: SsoShowUnexpectedStatusError,
  networkMessage: (cause) => `failed to get sso provider: ${cause}`,
  statusMessage: (_status, body) => `Unexpected error fetching identity provider: ${body}`,
});

const handleShowError = (providerId: string, cause: SupabaseApiError) =>
  mapStatusOrNetwork(cause).pipe(
    Effect.catchTag("SsoShowUnexpectedStatusError", (mapped) =>
      Effect.gen(function* () {
        if (mapped.status === 404) {
          return yield* new SsoShowNotFoundError({
            message: `An identity provider with ID ${quoteSsoString(providerId)} could not be found.`,
          });
        }
        return yield* mapped;
      }),
    ),
  );

export const ssoShow = Effect.fn("sso.show")(function* (flags: SsoShowFlags) {
  const output = yield* Output;
  const { projectHost } = yield* CommandSettings;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  yield* Effect.gen(function* () {
    const providerId = yield* Effect.fromResult(validateUuid(flags.providerId));

    const ref = yield* resolveProjectTarget(flags);

    yield* Effect.gen(function* () {
      const fetching =
        output.format === "text" ? yield* output.task("Fetching SSO provider...") : undefined;
      const response = yield* api.v1
        .getASsoProvider({ ref, provider_id: providerId }, yield* ssoReadRequestOptions)
        .pipe(
          Effect.tapError(() => fetching?.fail() ?? Effect.void),
          Effect.tapError((cause) => warnIfProjectUnhealthy(ref, cause)),
          Effect.catch((cause) => handleShowError(providerId, cause)),
        );
      yield* fetching?.clear ?? Effect.void;

      // `--metadata` short-circuits regardless of `--output`.
      if (flags.metadata) {
        yield* output.raw((response.saml?.metadata_xml ?? "") + "\n");
        return;
      }

      const outputFlagFormat = Option.getOrUndefined(outputFlag);

      if (outputFlagFormat === "env") {
        return yield* new SsoShowEnvNotSupportedError({
          message: "--output env flag is not supported",
        });
      }
      if (outputFlagFormat === "json") {
        yield* output.raw(encodeSortedJson(response));
        return;
      }
      if (outputFlagFormat === "yaml") {
        yield* output.raw(encodeStructYaml(response, SSO_PROVIDER_RESPONSE_SHAPE));
        return;
      }
      if (outputFlagFormat === "toml") {
        // TOML encoding can fail on a null element in an attribute-mapping `default` array.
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

      if (output.format === "json" || output.format === "stream-json") {
        yield* output.success("", { ...response });
        return;
      }

      yield* output.raw(renderSingleProvider(response, ref, projectHost));
    }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
