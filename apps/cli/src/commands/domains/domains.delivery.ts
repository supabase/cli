import { V1GetHostnameConfigOutput } from "@supabase/api/effect";
import { Effect, Layer, Option, Schema } from "effect";
import type {
  ResultReadyContext,
  V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { removedFlag, type RemovedSurfaceError } from "../../command-internal/removed-command.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { isMachineResourceFormat } from "../../shared/output/resource-format.ts";

import { OutputFlag } from "../../command-internal/global-flags.ts";
import { encodeEnv, encodeSortedJson } from "../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
  shapeAny,
  shapeBool,
  shapePtr,
  shapeSlice,
  shapeString,
  shapeStruct,
} from "../../command-internal/struct-output.encoders.ts";
import { formatHostnameStatus, type HostnameResponse } from "./domains.format.ts";

/**
 * Struct spec for the custom-hostname response, driving `-o yaml`/`-o toml`
 * key casing for every hostname subcommand; non-pointer fields are zero-filled.
 */
const HOSTNAME_RESPONSE_SHAPE = shapeStruct([
  ["custom_hostname", shapeString],
  [
    "data",
    shapeStruct([
      ["errors", shapeSlice(shapeAny)],
      ["messages", shapeSlice(shapeAny)],
      [
        "result",
        shapeStruct([
          ["custom_origin_server", shapeString],
          ["hostname", shapeString],
          ["id", shapeString],
          [
            "ownership_verification",
            shapeStruct([
              ["name", shapeString],
              ["type", shapeString],
              ["value", shapeString],
            ]),
          ],
          [
            "ssl",
            shapeStruct([
              ["status", shapeString],
              ["validation_errors", shapePtr(shapeSlice(shapeStruct([["message", shapeString]])))],
              [
                "validation_records",
                shapeSlice(
                  shapeStruct([
                    ["txt_name", shapeString],
                    ["txt_value", shapeString],
                  ]),
                ),
              ],
            ]),
          ],
          ["status", shapeString],
          ["verification_errors", shapePtr(shapeSlice(shapeString))],
        ]),
      ],
      ["success", shapeBool],
    ]),
  ],
  ["status", shapeString],
]);

function normalizeHostnameResponse(response: HostnameResponse) {
  const ownershipVerification = response.data.result.ownership_verification;
  const ssl = response.data.result.ssl;
  return {
    ...response,
    status: response.status ?? "",
    custom_hostname: response.custom_hostname ?? "",
    data: {
      ...response.data,
      result: {
        ...response.data.result,
        custom_origin_server: response.data.result.custom_origin_server ?? "",
        ownership_verification: {
          ...ownershipVerification,
          type: ownershipVerification?.type ?? "",
          name: ownershipVerification?.name ?? "",
          value: ownershipVerification?.value ?? "",
        },
        ssl: {
          ...ssl,
          status: ssl?.status ?? "",
          validation_records:
            ssl?.validation_records?.map((record) => ({
              ...record,
              txt_name: record.txt_name ?? "",
              txt_value: record.txt_value ?? "",
            })) ?? [],
        },
      },
    },
  };
}

export function domainsRuntime(leaf: string) {
  const runtime = managementApiRuntime(["domains", leaf]);
  // Mixed -o and --output-format errors historically omit the announced target.
  const context = Layer.unwrap(
    Effect.map(OutputFlag, (flag) =>
      isMachineResourceFormat(flag) ? Layer.fresh(machineErrorContextLayer) : Layer.empty,
    ),
  );
  return { ...runtime, required: Layer.merge(runtime.required, context) };
}

const onFlagsParsed = (flags: {
  readonly includeRawOutput: Option.Option<boolean>;
}): Effect.Effect<void, RemovedSurfaceError> =>
  Option.isSome(flags.includeRawOutput)
    ? removedFlag("--include-raw-output", "Use -o json instead.")
    : Effect.void;

export const hostnameResult = Effect.fnUntraced(function* (response: HostnameResponse) {
  const normalized = normalizeHostnameResponse(response);
  return {
    output: { ...normalized, message: "" } as const,
    hookData: { response, normalized, raw: isMachineResourceFormat(yield* OutputFlag) },
  };
});

type Result = Effect.Success<ReturnType<typeof hostnameResult>>;
export const hostnameDelivery = {
  // Struct encoding reorders missing fields that v3 appends after the API's own keys.
  // Validate the complete response without rebuilding it in schema order.
  output: Schema.declare(
    Schema.is(Schema.Struct({ ...V1GetHostnameConfigOutput.fields, message: Schema.Literal("") })),
  ),
  hooks: {
    onFlagsParsed,
    onResultReady: ({ hookData }: Result, { ux }: ResultReadyContext) => {
      if (hookData.raw) return Effect.void;
      const status = formatHostnameStatus(hookData.response);
      return status === ""
        ? Effect.void
        : ux.writeStderrLine(status.replace(/\n$/, ""), { suppressInMachineMode: true });
    },
    onV3ResultEncode: (
      { hookData: { response, normalized } }: Result,
      { outputFlag }: V3ResultEncodeContext,
    ) => {
      switch (outputFlag) {
        case "json":
          return encodeSortedJson(normalized);
        case "yaml":
          return encodeStructYaml(response, HOSTNAME_RESPONSE_SHAPE);
        case "toml":
          return encodeStructToml(response, HOSTNAME_RESPONSE_SHAPE);
        case "env":
          return encodeEnv(normalized) + "\n";
        default:
          return undefined;
      }
    },
  },
};

export const deleteMessage = "Deleted custom hostname config successfully.";
export const deleteDelivery = {
  output: Schema.Struct({ message: Schema.Literal(deleteMessage) }),
  hooks: {
    onFlagsParsed,
    onResultReady: (_: unknown, { ux }: ResultReadyContext) =>
      ux.writeStderrLine(deleteMessage, { suppressInMachineMode: true }),
  },
};
