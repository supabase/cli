import { V1GetASsoProviderOutput, V1ListAllSsoProviderOutput } from "@supabase/api/effect";
import { Effect, Layer, Option, Schema } from "effect";
import type { V3ResultEncodeContext } from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import {
  encodeEnv,
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
  type OutputShape,
} from "../../command-internal/struct-output.encoders.ts";
import { SsoShowEnvNotSupportedError, SsoTomlEncodeError } from "./sso.errors.ts";
import {
  renderInfoMarkdown,
  renderListProviders,
  renderSingleProvider,
  type SsoInfoPayload,
  type SsoProviderView,
} from "./sso.format.ts";
import { SSO_PROVIDER_RESPONSE_SHAPE, SSO_PROVIDERS_WRAPPER_SHAPE } from "./sso.response-shape.ts";

export function ssoRuntime(leaf: string) {
  const runtime = managementApiRuntime(["sso", leaf]);
  return {
    required: runtime.required,
    completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
  };
}

const message = Schema.Literal("");
export const infoDelivery = {
  output: Schema.Struct({
    acs_url: Schema.String,
    entity_id: Schema.String,
    relay_state: Schema.String,
    message,
  }),
  hooks: {
    onV3ResultEncode: (
      {
        output: { acs_url, entity_id, relay_state },
        hookData,
      }: { output: SsoInfoPayload; hookData: string },
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      const payload = { acs_url, entity_id, relay_state };
      switch (outputFlag) {
        case "env":
          return encodeEnv(payload) + "\n";
        case "json":
          return encodeSortedJson(payload);
        case "yaml":
          return encodeYaml(payload);
        case "toml":
          return encodeToml(payload) + "\n";
      }
      return format === "text" ? renderInfoMarkdown(hookData) : undefined;
    },
  },
};

export const listOutput = Schema.Struct({
  providers: V1ListAllSsoProviderOutput.fields.items,
  message,
});
export const providerOutput = Schema.Struct({ ...V1GetASsoProviderOutput.fields, message });
// POST and PUT validate against the operation schema but also return unmodeled API fields in v3.
export const mutationOutput = Schema.JsonObject;

// The synchronous v3 hook cannot fail with a typed error. Prepare fallible encodings
// after the request so a TOML failure still reports the shipped SSO error.
function prepare<A extends object>(
  payload: A,
  shape: OutputShape,
  text: () => string,
  metadata?: boolean,
) {
  return Effect.gen(function* () {
    const flag = Option.getOrUndefined(yield* OutputFlag);
    if (metadata === false && flag === "env") {
      return yield* new SsoShowEnvNotSupportedError({
        message: "--output env flag is not supported",
      });
    }
    const toml =
      !metadata && flag === "toml"
        ? yield* Effect.try({
            try: () => encodeStructToml(payload, shape),
            catch: (cause) =>
              new SsoTomlEncodeError({
                message: `failed to output toml: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          })
        : undefined;
    return {
      output: { ...payload, message: "" as const },
      hookData: { payload, shape, text, metadata, toml },
    };
  });
}

export const listResult = (providers: typeof listOutput.Type.providers) =>
  prepare({ providers }, SSO_PROVIDERS_WRAPPER_SHAPE, () => renderListProviders(providers));

export const providerResult = <A extends object>({
  payload,
  provider,
  ref,
  metadata,
}: {
  payload: A;
  provider: SsoProviderView;
  ref: string;
  metadata?: boolean;
}) =>
  prepare(
    payload,
    SSO_PROVIDER_RESPONSE_SHAPE,
    () =>
      metadata ? (provider.saml?.metadata_xml ?? "") + "\n" : renderSingleProvider(provider, ref),
    metadata,
  );

export const providerHooks = {
  onV3ResultEncode: (
    {
      hookData,
    }: {
      hookData: {
        payload: object;
        shape: OutputShape;
        text: () => string;
        metadata: boolean | undefined;
        toml: string | undefined;
      };
    },
    { format, outputFlag }: V3ResultEncodeContext,
  ) => {
    const { payload, shape, text, metadata, toml } = hookData;
    // TODO(CLI-3447): Replace raw XML in v4. In v3 it wins over both output flags.
    if (metadata) return text();
    switch (outputFlag) {
      case "json":
        return encodeSortedJson(payload);
      case "yaml":
        return encodeStructYaml(payload, shape);
      case "toml":
        return toml;
      case "env":
        return shape === SSO_PROVIDERS_WRAPPER_SHAPE ? encodeEnv(payload) + "\n" : "";
    }
    return format === "text" ? text() : undefined;
  },
};
