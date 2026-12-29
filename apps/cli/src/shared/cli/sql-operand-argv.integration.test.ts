import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Stdio } from "effect";

import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
} from "../../../tests/helpers/mocks.ts";
import { rootCommandForFeatures } from "../../cli/root.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { commandRuntimeLayer } from "../runtime/command-runtime.layer.ts";
import * as Platform from "../runtime/platform.ts";
import { prepareCliArgs } from "./run.ts";

describe("db query SQL starting with a comment", () => {
  it.live("is not recorded as a flag in telemetry", () => {
    const analytics = mockContextualAnalytics();
    const { args } = prepareCliArgs(rootCommandForFeatures(), [
      "db",
      "query",
      "-- note\nselect 1",
      "--read-only",
    ]);
    return Effect.void.pipe(
      withCommandTelemetry({ flags: { "read-only": Option.some(true) } }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed([...args]) }),
          commandRuntimeLayer(["db", "query"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties.flags).toEqual({ "read-only": true });
          expect(JSON.stringify(analytics.captured)).not.toContain("select 1");
        }),
      ),
    );
  });
});
