import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import { isolatedHomeLayer } from "../../../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockTelemetryRuntime,
  mockTty,
} from "../../../../tests/helpers/mocks.ts";
import { commandExecutorLayer } from "../../../command-internal/command-executor.ts";
import { GLOBAL_FLAGS } from "../../../command-internal/global-flags.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { commandTargetLayer } from "../../../shared/output/command-target.layer.ts";
import { textCliOutputFormatter } from "../../../shared/output/text-formatter.ts";
import { dbCommand } from "../db.command.ts";

it.effect("records db dump -x as exclude without disclosing the table name", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const argv = [
      "db",
      "dump",
      "--workdir",
      home,
      "--dry-run",
      "--data-only",
      "-x",
      "public.users",
    ];
    const analytics = mockContextualAnalytics();
    const out = mockOutput({ format: "text" });
    const root = Command.make("supabase").pipe(
      Command.withSubcommands([dbCommand]),
      Command.withGlobalFlags(GLOBAL_FLAGS),
    );
    yield* Command.runWith(root, { version: "test" })(argv).pipe(
      Effect.provide(
        Layer.mergeAll(
          commandExecutorLayer,
          CliOutput.layer(textCliOutputFormatter()),
          Layer.succeed(CliArgs, { args: argv }),
          Stdio.layerTest({ args: Effect.succeed(argv) }),
          out.layer,
          commandTargetLayer.pipe(Layer.provide(out.layer)),
          analytics.layer,
          mockTelemetryRuntime({ configDir: home }),
          mockTty(),
          mockProcessControl().layer,
          isolatedHomeLayer(home, { SUPABASE_HOME: home }),
        ),
      ),
    );
    const events = analytics.captured.filter(({ event }) => event === "cli_command_executed");
    expect(events.map(({ properties }) => properties.flags)).toEqual([
      {
        "dry-run": true,
        "data-only": true,
        workdir: "<redacted>",
        exclude: "<redacted>",
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
