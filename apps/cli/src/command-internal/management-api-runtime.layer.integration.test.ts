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
import { backupsCommand } from "../commands/backups/backups.command.ts";
import { projectsCommand } from "../commands/projects/projects.command.ts";
import { ApiMaxRetriesError } from "../config/command-settings.layer.ts";
import { domainsCommand } from "../commands/domains/domains.command.ts";
import { snippetsCommand } from "../commands/snippets/snippets.command.ts";
import { sslEnforcementCommand } from "../commands/ssl-enforcement/ssl-enforcement.command.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { EventCommandExecuted, PropExitCode } from "../shared/telemetry/event-catalog.ts";
import { commandExecutorLayer } from "./command-executor.ts";
import { GLOBAL_FLAGS } from "./global-flags.ts";

const tempRoot = useTempWorkdir("supabase-management-api-runtime-int-");

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([
    backupsCommand,
    projectsCommand,
    domainsCommand,
    snippetsCommand,
    sslEnforcementCommand,
  ]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

describe("managementApiRuntimeLayer", () => {
  it.effect.each([
    ...[
      ["projects", "delete"],
      ["backups", "restore"],
      ["projects", "list"],
    ].map((args) => ({
      provided: "during managed settings acquisition",
      args,
      command: args.join(" "),
      invalidSettings: true,
    })),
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
  ])("records one failure for $command ($provided)", (testCase) => {
    const { args, command } = testCase;
    const flags = "flags" in testCase ? testCase.flags : undefined;
    const invalidSettings = "invalidSettings" in testCase;
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({});
    const analytics = mockContextualAnalytics();
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
      expect(error).toBeInstanceOf(invalidSettings ? ApiMaxRetriesError : AccessTokenRequiredError);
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
        error_fingerprint: invalidSettings
          ? "tag:ApiMaxRetriesError"
          : "tag:AccessTokenRequiredError",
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
            runtimeInfo: isolatedHomeLayer(tempRoot.current, {
              SUPABASE_NO_KEYRING: "1",
              ...(invalidSettings ? { SUPABASE_API_MAX_RETRIES: "-1" } : {}),
            }),
          }),
          commandExecutorLayer,
          CliOutput.layer(textCliOutputFormatter()),
          mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
          Stdio.layerTest({ args: Effect.succeed(args) }),
        ),
      ),
    );
  });
});
