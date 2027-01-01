import { Effect, Layer, Schema } from "effect";
import { Output } from "../../src/shared/output/output.service.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../src/command-internal/command-executor.ts";
import { commandProjectLayer } from "../../src/command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../src/shared/runtime/command-runtime.layer.ts";
import * as Platform from "../../src/shared/runtime/platform.ts";
import { startDelivery } from "../../src/commands/start/start.command.ts";
import { stopDelivery } from "../../src/commands/stop/stop.command.ts";
import { statusDelivery } from "../../src/commands/status/status.command.ts";
import { dbStartDelivery } from "../../src/commands/db/start/start.command.ts";
import { bucketsDelivery } from "../../src/commands/seed/buckets/buckets.command.ts";
import { seedBuckets as seed } from "../../src/commands/seed/buckets/buckets.handler.ts";
import { stackStartDelivery } from "../../src/commands/experimental/stack/start/start.command.ts";
import { stackStopDelivery } from "../../src/commands/experimental/stack/stop/stop.command.ts";
import { stackStatusDelivery } from "../../src/commands/experimental/stack/status/status.command.ts";
import { stackModeStatus as linkedStatus } from "../../src/commands/experimental/stack/status/stack-mode-status.handler.ts";
import { mockAnalytics, mockProcessControl, mockOutput } from "./mocks.ts";

// Keep payload assertions on the encoded machine result, separate from text progress.
export function lifecycleOutput(options?: Parameters<typeof mockOutput>[0]) {
  const out = mockOutput(options);
  const layer = Layer.effect(
    Output,
    Output.use((output) =>
      Effect.succeed({
        ...output,
        result: (value: unknown) =>
          Effect.gen(function* () {
            const { message, ...data } = yield* Schema.decodeUnknownEffect(
              Schema.Record(Schema.String, Schema.Unknown),
            )(value).pipe(Effect.orDie);
            out.messages.push({
              type: "success",
              message: typeof message === "string" ? message : "",
              data,
            });
            yield* output.result(value);
          }),
      }),
    ),
  ).pipe(Layer.provide(out.layer));
  return Object.assign(out, { layer });
}

const services = (...path: string[]) =>
  Layer.mergeAll(
    commandExecutorLayer,
    mockProcessControl().layer,
    commandRuntimeLayer(path).pipe(Layer.provide(Platform.cryptoLayer)),
  );

const runtime = (...path: string[]) => Effect.provide([services(...path), mockAnalytics().layer]);

export const start = (flags: Parameters<typeof startDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(startDelivery, flags, Layer.empty)).pipe(
    Effect.provide(services("start")),
  );
export const stop = (flags: Parameters<typeof stopDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(stopDelivery, flags, Layer.empty)).pipe(runtime("stop"));
export const status = (flags: Parameters<typeof statusDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(statusDelivery, flags, Layer.empty)).pipe(runtime("status"));
export const dbStart = (flags: Parameters<typeof dbStartDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(dbStartDelivery, flags, Layer.empty)).pipe(
    runtime("db", "start"),
  );
export const seedBuckets = (flags: Parameters<typeof seed>[0]) =>
  CommandExecutor.use((e) =>
    e.run({ ...bucketsDelivery, handler: () => seed(flags) }, {}, Layer.empty),
  ).pipe(runtime("seed", "buckets"), Effect.provide(commandProjectLayer));
export const stackStop = (flags: Parameters<typeof stackStopDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(stackStopDelivery, flags, Layer.empty)).pipe(
    runtime("experimental", "stack", "stop"),
  );
export const stackStatus = (flags: Parameters<typeof stackStatusDelivery.handler>[0]) =>
  CommandExecutor.use((e) => e.run(stackStatusDelivery, flags, Layer.empty)).pipe(
    runtime("experimental", "stack", "status"),
  );
export const stackModeStatus = (flags: Parameters<typeof linkedStatus>[0]) =>
  CommandExecutor.use((e) =>
    e.run({ ...stackStatusDelivery, handler: linkedStatus }, flags, Layer.empty),
  ).pipe(runtime("status"));

// Native fixtures need the created stack ID for inspection and teardown.
export const stackStart = (flags: Parameters<typeof stackStartDelivery.handler>[0]) =>
  Effect.gen(function* () {
    let id = "";
    yield* CommandExecutor.use((e) =>
      e.run(
        {
          ...stackStartDelivery,
          handler: () =>
            stackStartDelivery.handler(flags).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  id = result.output.id;
                }),
              ),
            ),
        },
        flags,
        Layer.empty,
      ),
    );
    return id;
  }).pipe(runtime("experimental", "stack", "start"));
