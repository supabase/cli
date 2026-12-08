import { Effect, Option } from "effect";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import type { ProjectTargetFlagValues } from "../../command-internal/target/target-flags.ts";
import { Output } from "../output/output.service.ts";
import {
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
import { ComputeEnvNotSupportedError } from "./compute-command.errors.ts";

const PAYLOAD_FORMATS = new Set(["json", "yaml", "toml", "env"]);

function emitsPayloadFor(outputFlagFormat: string | undefined): boolean {
  return outputFlagFormat !== undefined && PAYLOAD_FORMATS.has(outputFlagFormat);
}

export const emitComputeMachineOutput = Effect.fnUntraced(function* (
  payload: Record<string, unknown>,
) {
  const output = yield* Output;
  const outputFlagFormat = Option.getOrUndefined(yield* OutputFlag);

  if (!emitsPayloadFor(outputFlagFormat)) {
    return false;
  }

  if (outputFlagFormat === "env") {
    return yield* new ComputeEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }

  if (outputFlagFormat === "json") {
    yield* output.raw(encodeSortedJson(payload));
    return true;
  }
  if (outputFlagFormat === "yaml") {
    yield* output.raw(encodeYaml(payload));
    return true;
  }
  yield* output.raw(encodeToml(payload));
  return true;
});

export const computeMachineOutputRequested = Effect.fnUntraced(function* () {
  return emitsPayloadFor(Option.getOrUndefined(yield* OutputFlag));
});

export const rejectComputeEnvOutput = Effect.fnUntraced(function* () {
  if (Option.getOrUndefined(yield* OutputFlag) === "env") {
    return yield* new ComputeEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
});

export const computeRemoteSuffix = (flags: ProjectTargetFlagValues, ref: string): string =>
  Option.isSome(flags.projectRef) || Option.exists(flags.remote, (value) => value._tag !== "Linked")
    ? ` --remote=${ref}`
    : "";

export const computeRenderFormat = Effect.fnUntraced(function* () {
  const output = yield* Output;
  const outputFlagFormat = Option.getOrUndefined(yield* OutputFlag);
  const forcesText = outputFlagFormat !== undefined && !emitsPayloadFor(outputFlagFormat);
  return forcesText ? ("text" as const) : output.format;
});
