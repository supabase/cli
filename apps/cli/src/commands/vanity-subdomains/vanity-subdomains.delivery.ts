import {
  V1ActivateVanitySubdomainConfigOutput,
  V1CheckVanitySubdomainAvailabilityOutput,
  V1GetVanitySubdomainConfigOutput,
} from "@supabase/api/effect";
import { Effect, Layer, Option, Schema, Struct } from "effect";
import type {
  ResultReadyContext,
  V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { isMachineResourceFormat } from "../../shared/output/resource-format.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { encodeEnv, encodeSortedJson } from "../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
  type OutputShape,
  shapeBool,
  shapePtr,
  shapeString,
  shapeStruct,
} from "../../command-internal/struct-output.encoders.ts";

export function vanityRuntime(leaf: "get" | "check-availability" | "activate" | "delete") {
  const runtime = managementApiRuntime(["vanity-subdomains", leaf]);
  return {
    // In v3, raw -o formats report failures through the outer CLI without a target.
    // Keep target announcements local to the operation in those modes only.
    required: Layer.merge(
      runtime.required,
      Layer.unwrap(
        OutputFlag.pipe(
          Effect.map((flag) =>
            isMachineResourceFormat(flag) ? Layer.fresh(machineErrorContextLayer) : Layer.empty,
          ),
        ),
      ),
    ),
    completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
  };
}

function encodeResource(
  output: typeof getOutput.Type | typeof checkOutput.Type | typeof activateOutput.Type,
  shape: OutputShape,
  { outputFlag, format }: V3ResultEncodeContext,
  text: () => string,
) {
  const response = Struct.omit(output, ["message"]);
  switch (outputFlag) {
    case "json":
      return encodeSortedJson(response);
    case "yaml":
      return encodeStructYaml(response, shape);
    case "toml":
      return encodeStructToml(response, shape);
    case "env":
      return encodeEnv(response) + "\n";
  }
  return format === "text" ? text() : undefined;
}

const getShape = shapeStruct([
  ["custom_domain", shapePtr(shapeString)],
  ["status", shapeString],
]);
const availabilityShape = shapeStruct([["available", shapeBool]]);
const activateShape = shapeStruct([["custom_domain", shapeString]]);
const message = Schema.Literal("");
const getOutput = Schema.Struct({ ...V1GetVanitySubdomainConfigOutput.fields, message });
const checkOutput = Schema.Struct({ ...V1CheckVanitySubdomainAvailabilityOutput.fields, message });
const activateOutput = Schema.Struct({ ...V1ActivateVanitySubdomainConfigOutput.fields, message });
const deleteOutput = Schema.Struct({ message: Schema.String });

export const getDelivery = {
  output: getOutput,
  hooks: {
    onV3ResultEncode: (
      { output }: { output: typeof getOutput.Type },
      context: V3ResultEncodeContext,
    ) =>
      encodeResource(
        output,
        getShape,
        context,
        () =>
          `Status: ${output.status}\n` +
          (output.custom_domain === undefined ? "" : `Vanity subdomain: ${output.custom_domain}\n`),
      ),
  },
};

export const checkDelivery = {
  output: checkOutput,
  hooks: {
    onV3ResultEncode: (
      {
        output,
        hookData,
      }: { output: typeof checkOutput.Type; hookData: { desiredSubdomain: string } },
      context: V3ResultEncodeContext,
    ) =>
      encodeResource(
        output,
        availabilityShape,
        context,
        () => `Subdomain ${hookData.desiredSubdomain} available: ${output.available}\n`,
      ),
  },
};

export const activateDelivery = {
  output: activateOutput,
  hooks: {
    onV3ResultEncode: (
      { output }: { output: typeof activateOutput.Type },
      context: V3ResultEncodeContext,
    ) =>
      encodeResource(
        output,
        activateShape,
        context,
        () => `Activated vanity subdomain at ${output.custom_domain}\n`,
      ),
  },
};

type DeleteResult = { output: typeof deleteOutput.Type };
export const deleteDelivery = {
  output: deleteOutput,
  hooks: {
    // Every explicit -o, including pretty, requests stderr-only success in v3.
    onResultReady: ({ output }: DeleteResult, { ux }: ResultReadyContext) =>
      Effect.gen(function* () {
        const flag = Option.flatten(yield* Effect.serviceOption(OutputFlag));
        yield* ux.writeStderrLine(output.message, { suppressInMachineMode: Option.isNone(flag) });
      }),
    onV3ResultEncode: (_: DeleteResult, { outputFlag }: V3ResultEncodeContext) =>
      outputFlag ? "" : undefined,
  },
};
