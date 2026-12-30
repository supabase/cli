import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import {
  emptyEnv,
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
} from "../../../tests/helpers/mocks.ts";
import { rootCommandForFeatures } from "../../cli/root.ts";
import { dbQueryCommand } from "../../commands/db/query/query.command.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { textCliOutputFormatter } from "../output/text-formatter.ts";
import { commandRuntimeLayer } from "../runtime/command-runtime.layer.ts";
import * as Platform from "../runtime/platform.ts";
import { CliArgs } from "./cli-args.service.ts";
import { prepareCliArgs } from "./run.ts";

describe("db query SQL starting with a comment", () => {
  it.live("reaches the handler as the SQL argument", () =>
    Effect.gen(function* () {
      const received: Array<{ sql: string | undefined; readOnly: boolean }> = [];
      const query = dbQueryCommand.pipe(
        Command.withHandler(({ sql, readOnly }) =>
          Effect.sync(() => {
            received.push({ sql: Option.getOrUndefined(sql), readOnly });
          }),
        ),
      );
      const db = Command.make("db").pipe(Command.withSubcommands([query]));
      const root = Command.make("supabase").pipe(Command.withSubcommands([db]));
      const cliArgs = prepareCliArgs(root, ["db", "query", "-- note\nselect 1", "--read-only"]);

      yield* Command.runWith(root, { version: "0.0.0-test" })(cliArgs.args).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliOutput.layer(textCliOutputFormatter()),
            Layer.succeed(CliArgs, cliArgs),
            mockOutput({ format: "text" }).layer,
            emptyEnv(),
          ),
        ),
      );

      expect(received).toEqual([{ sql: "-- note\nselect 1", readOnly: true }]);
    }),
  );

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
