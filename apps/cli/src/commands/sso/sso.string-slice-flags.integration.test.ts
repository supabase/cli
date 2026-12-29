import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Predicate } from "effect";
import { CliOutput, Command } from "effect/cli";

import { normalizeCause } from "../../shared/output/normalize-error.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import { commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { TelemetryRuntime } from "../../shared/telemetry/runtime.service.ts";
import { makeTelemetryIdentity } from "../../shared/telemetry/identity.ts";
import { mockOutput, mockRuntimeInfo, processEnvLayer } from "../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  mockCommandSettings,
  mockCommandPlatformApi,
  useTempWorkdir,
} from "../../../tests/helpers/command-mocks.ts";
import { ssoCommand } from "./sso.command.ts";

// All four sso domain-list flags are CSV string-slice flags, so malformed CSV
// aborts flag parsing — before the handler and its eager token resolution —
// with an `invalid argument "<value>" for "<flag>" flag: <reason>` line on stderr. These run
// through the whole command tree to cover the real flag wiring and renderer.

const tempRoot = useTempWorkdir("supabase-sso-string-slice-int-");

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([ssoCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

function setup() {
  const out = mockOutput({ format: "text" });
  const api = mockCommandPlatformApi({
    response: { status: 200, body: {} },
  });
  const runtime = buildTestRuntime({
    out,
    api,
    cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
    // Keep the file-based token fallback inside this test's isolated tempRoot
    // so a stray token at the shared default test home can't leak in.
    runtimeInfo: mockRuntimeInfo({ homeDir: tempRoot.current }),
  });
  const layer = Layer.mergeAll(
    runtime,
    commandExecutorLayer,
    CliOutput.layer(textCliOutputFormatter()),
    // An ambient SUPABASE_ACCESS_TOKEN or keyring entry would let a
    // regression reach the real Management API layer nondeterministically.
    processEnvLayer({ SUPABASE_NO_KEYRING: "1" }),
    Layer.succeed(
      TelemetryRuntime,
      TelemetryRuntime.of({
        configDir: `${tempRoot.current}/.supabase`,
        consent: "granted",
        deviceId: "test-device-id",
        sessionId: "test-session-id",
        identity: makeTelemetryIdentity(undefined),
        isFirstRun: false,
        isTty: false,
        isCi: false,
        os: "linux",
        arch: "x64",
        cliVersion: "0.1.0",
      }),
    ),
  );
  return { layer, api };
}

describe("sso StringSlice flags", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly args: ReadonlyArray<string>;
    readonly message: string;
  }> = [
    {
      name: "add: malformed --domains",
      args: ["sso", "add", "--type", "saml", "--domains", 'a"b'],
      message:
        'invalid argument "a\\"b" for "--domains" flag: parse error on line 1, column 2: bare " in non-quoted-field',
    },
    {
      name: "update: malformed --domains",
      args: ["sso", "update", "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8", "--domains", 'a"b'],
      message:
        'invalid argument "a\\"b" for "--domains" flag: parse error on line 1, column 2: bare " in non-quoted-field',
    },
    {
      name: "update: malformed --add-domains",
      args: ["sso", "update", "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8", "--add-domains", '"x'],
      message:
        'invalid argument "\\"x" for "--add-domains" flag: parse error on line 1, column 3: extraneous or missing " in quoted-field',
    },
    {
      name: "update: malformed --remove-domains",
      args: ["sso", "update", "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8", "--remove-domains", '"x'],
      message:
        'invalid argument "\\"x" for "--remove-domains" flag: parse error on line 1, column 3: extraneous or missing " in quoted-field',
    },
  ];

  for (const { name, args, message } of cases) {
    it.effect(`${name} CSV fails at parse time with the exact diagnostic`, () => {
      const { layer, api } = setup();
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(
            exit.cause.reasons
              .filter(Cause.isFailReason)
              .some((reason) => Predicate.isTagged(reason.error, "AccessTokenRequiredError")),
          ).toBe(false);
          expect(normalizeCause(exit.cause).message).toBe(message);
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    });
  }
});
