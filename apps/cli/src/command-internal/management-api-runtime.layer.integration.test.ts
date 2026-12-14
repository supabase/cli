import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import {
  buildTestRuntime,
  isolatedHomeLayer,
  mockCommandPlatformApi,
  mockCommandSettings,
  useTempWorkdir,
} from "../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockTelemetryRuntime,
} from "../../tests/helpers/mocks.ts";
import { AccessTokenRequiredError } from "../auth/errors.ts";
import { domainsCommand } from "../commands/domains/domains.command.ts";
import { snippetsCommand } from "../commands/snippets/snippets.command.ts";
import { sslEnforcementCommand } from "../commands/ssl-enforcement/ssl-enforcement.command.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { EventCommandExecuted, PropExitCode } from "../shared/telemetry/event-catalog.ts";
import { GLOBAL_FLAGS } from "./global-flags.ts";

const tempRoot = useTempWorkdir("supabase-management-api-runtime-int-");

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([domainsCommand, snippetsCommand, sslEnforcementCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

describe("managementApiRuntimeLayer", () => {
  it.effect.each([
    { provided: "by the command", args: ["snippets", "list"], command: "snippets list" },
    {
      provided: "inside the handler",
      args: ["ssl-enforcement", "get", "--experimental"],
      command: "ssl-enforcement get",
    },
    {
      provided: "with a free-form flag",
      args: ["domains", "create", "--custom-hostname", "private.example.com"],
      command: "domains create",
      flags: { "custom-hostname": "<redacted>" },
    },
  ])(
    "records a missing token once as the command when provided $provided",
    ({ args, command, flags }) => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi({});
      const analytics = mockContextualAnalytics();
      return Effect.gen(function* () {
        const error = yield* Effect.flip(
          Command.runWith(testRoot, { version: "0.0.0-test" })(args),
        );
        expect(error).toBeInstanceOf(AccessTokenRequiredError);
        expect(api.requests).toHaveLength(0);
        expect([out.messages, out.failures]).toEqual([[], []]);
        const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
        expect(events).toHaveLength(1);
        expect(events[0]?.properties).toMatchObject({
          command,
          command_run_id: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
          ),
          [PropExitCode]: 1,
          error_fingerprint: "tag:AccessTokenRequiredError",
        });
        if (flags) expect(events[0]?.properties.flags).toEqual(flags);
        expect(JSON.stringify(events[0])).not.toContain("private.example.com");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            buildTestRuntime({
              out,
              api,
              analytics,
              cliArgs: args,
              cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
              // The real layer reads the token, so keep an ambient token or keyring entry out.
              runtimeInfo: isolatedHomeLayer(tempRoot.current, { SUPABASE_NO_KEYRING: "1" }),
            }),
            CliOutput.layer(textCliOutputFormatter()),
            mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
            Stdio.layerTest({ args: Effect.succeed(args) }),
          ),
        ),
      );
    },
  );
});
