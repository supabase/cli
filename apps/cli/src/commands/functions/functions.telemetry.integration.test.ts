import { expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";
import {
  buildTestRuntime,
  isolatedHomeLayer,
  mockCommandPlatformApi,
  mockCommandSettings,
  useTempWorkdir,
} from "../../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockTelemetryRuntime,
} from "../../../tests/helpers/mocks.ts";
import { commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import { functionsCommand } from "./functions.command.ts";

const tempRoot = useTempWorkdir("supabase-functions-telemetry-");
const root = Command.make("supabase").pipe(
  Command.withSubcommands([functionsCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

it.effect.each([
  {
    command: "new",
    args: ["invalid/name", "--auth", "none"],
    flags: { auth: "none" },
    fingerprint: "tag:FunctionsNewInvalidSlugError",
  },
  {
    command: "deploy",
    args: ["hello", "-j", "2", "--import-map", "private.json"],
    flags: { jobs: "<redacted>", "import-map": "<redacted>" },
    fingerprint: "error:unknown",
    errorMessage: "--jobs must be used together with --use-api",
  },
  {
    command: "deploy",
    args: ["hello", "--jobs", "2", "--import-map", "private.json"],
    flags: { jobs: "<redacted>", "import-map": "<redacted>" },
    fingerprint: "error:unknown",
    errorMessage: "--jobs must be used together with --use-api",
  },
  {
    command: "download",
    args: ["invalid/name", "--use-api"],
    flags: { "use-api": true },
    fingerprint: "tag:InvalidFunctionSlugError",
  },
])(
  "functions $command records the registered flag policy for $args",
  ({ command, args, flags, fingerprint, errorMessage }) => {
    const argv = ["functions", command, ...args, "--workdir", tempRoot.current];
    const analytics = mockContextualAnalytics();
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out: mockOutput({ format: "text" }),
        api: mockCommandPlatformApi(),
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        analytics,
        runtimeInfo: isolatedHomeLayer(tempRoot.current, {
          SUPABASE_HOME: tempRoot.current,
          SUPABASE_ACCESS_TOKEN: `sbp_${"a".repeat(40)}`,
          SUPABASE_NO_KEYRING: "1",
        }),
      }),
      CliOutput.layer(textCliOutputFormatter()),
      commandExecutorLayer,
      mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
      Stdio.layerTest({ args: Effect.succeed(argv) }),
    );

    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Command.runWith(root, { version: "test" })(argv));

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit) && errorMessage !== undefined) {
        expect(Cause.squash(exit.cause)).toHaveProperty("message", errorMessage);
      }
      expect(analytics.captured).toEqual([
        expect.objectContaining({
          event: "cli_command_executed",
          properties: expect.objectContaining({
            command: `functions ${command}`,
            exit_code: 1,
            error_fingerprint: fingerprint,
            flags: { ...flags, workdir: "<redacted>" },
          }),
        }),
      ]);
    }).pipe(Effect.provide(layer));
  },
);
