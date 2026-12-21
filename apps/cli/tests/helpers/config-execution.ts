import { configFlagValidation } from "../../src/commands/config/config.delivery.ts";
import { Effect, Layer, Schema } from "effect";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../src/command-internal/command-executor.ts";
import { commandProjectLayer } from "../../src/command-internal/command-project.service.ts";
import { Output } from "../../src/shared/output/output.service.ts";
import { commandRuntimeLayer } from "../../src/shared/runtime/command-runtime.layer.ts";
import * as Platform from "../../src/shared/runtime/platform.ts";
import { configDiffDelivery } from "../../src/commands/config/diff/diff.command.ts";
import { configPushDelivery } from "../../src/commands/config/push/push.command.ts";
import { configPullDelivery } from "../../src/commands/config/pull/pull.command.ts";
import { configValidateDelivery } from "../../src/commands/config/validate/validate.command.ts";
import { configConvertDelivery } from "../../src/commands/config/convert/convert.command.ts";
import { mockAnalytics, mockProcessControl, mockOutput } from "./mocks.ts";

// Keep the existing payload assertions while exercising the encoded result, not Output.success.
const decode = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));
export function configTestOutput(options: Parameters<typeof mockOutput>[0]) {
  const out = mockOutput(options);
  const layer = Layer.effect(
    Output,
    Output.use((output) =>
      Effect.succeed({
        ...output,
        result: (value: unknown) =>
          Effect.gen(function* () {
            const { message, ...data } = yield* decode(value).pipe(Effect.orDie);
            if (typeof message !== "string") return yield* Effect.die("missing config message");
            out.messages.push({ type: "success", message, data });
          }),
      }),
    ),
  ).pipe(Layer.provide(out.layer));
  return Object.assign(out, { layer });
}

const runtime = (leaf: string) =>
  commandRuntimeLayer(["config", leaf]).pipe(Layer.provide([Platform.layer, Platform.cryptoLayer]));

export const configDiff = (flags: Parameters<typeof configDiffDelivery.handler>[0]) =>
  CommandExecutor.use((executor) => executor.run(configDiffDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      runtime("diff"),
      configFlagValidation,
      commandProjectLayer,
    ]),
  );

export const configPull = (
  flags: Parameters<typeof configPullDelivery.handler>[0],
  required = Layer.empty,
) =>
  CommandExecutor.use((executor) => executor.run(configPullDelivery, flags, required)).pipe(
    Effect.provide([
      commandExecutorLayer,
      runtime("pull"),
      configFlagValidation,
      commandProjectLayer,
    ]),
  );

export const configPush = (flags: Parameters<typeof configPushDelivery.handler>[0]) =>
  CommandExecutor.use((executor) => executor.run(configPushDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, runtime("push"), commandProjectLayer]),
  );

export const configConvert = (flags: Parameters<typeof configConvertDelivery.handler>[0]) =>
  CommandExecutor.use((executor) => executor.run(configConvertDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      runtime("convert"),
      configFlagValidation,
      mockProcessControl().layer,
    ]),
  );

export const configValidate = (flags: Parameters<typeof configValidateDelivery.handler>[0]) =>
  CommandExecutor.use((executor) => executor.run(configValidateDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      runtime("validate"),
      configFlagValidation,
      mockAnalytics().layer,
    ]),
  );
