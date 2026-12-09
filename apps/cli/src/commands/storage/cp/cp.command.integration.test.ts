import { describe, expect, it } from "@effect/vitest";
import { BunCrypto, BunServices } from "@effect/platform-bun";
import { Cause, Effect, Exit, Layer, Option, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { textCliOutputFormatter } from "../../../shared/output/text-formatter.ts";
import { normalizeCause } from "../../../shared/output/normalize-error.ts";
import { GLOBAL_FLAGS } from "../../../command-internal/global-flags.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
  mockTty,
  processEnvLayer,
} from "../../../../tests/helpers/mocks.ts";
import { makeTelemetryIdentity } from "../../../shared/telemetry/identity.ts";
import { TelemetryRuntime } from "../../../shared/telemetry/runtime.service.ts";
import { storageCommand } from "../storage.command.ts";
import { commandTargetLayer } from "../../../shared/output/command-target.layer.ts";
import { isolatedHomeLayer, useTempWorkdir } from "../../../../tests/helpers/command-mocks.ts";
import { EventCommandExecuted } from "../../../shared/telemetry/event-catalog.ts";

// Proves `--jobs`'s negative-value rejection is wired into the real command tree, ahead of the
// `--experimental` gate and the `--remote`/`--local` mutex check in the handler — not just
// reachable by calling `storageCp` directly with a handcrafted flags object, which
// `cp.integration.test.ts` can't exercise since it calls the handler directly.
const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([storageCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

import { commandExecutorLayer } from "../../../command-internal/command-executor.ts";

function setup(
  args: ReadonlyArray<string>,
  configDir = "/tmp/supabase-storage-cp-jobs-test/.supabase",
) {
  const out = mockOutput({ format: "text" });
  const analytics = mockContextualAnalytics();
  const layer = Layer.mergeAll(
    commandExecutorLayer,
    BunServices.layer,
    BunCrypto.layer,
    CliOutput.layer(textCliOutputFormatter()),
    out.layer,
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    Layer.succeed(CliArgs, { args }),
    // The jobs check never reaches `storageGatewayRuntimeLayer`'s lazy cliSettings/credentials
    // factory, but isolate ambient env defensively anyway.
    processEnvLayer({ SUPABASE_NO_KEYRING: "1" }),
    mockRuntimeInfo(),
    mockProcessControl().layer,
    mockTty({ stdinIsTty: false, stdoutIsTty: false }),
    analytics.layer,
    Layer.succeed(
      TelemetryRuntime,
      TelemetryRuntime.of({
        configDir,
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
  return { layer, analytics };
}

describe("storage cp telemetry", () => {
  const tmp = useTempWorkdir();

  it.effect("counts clustered storage shorthands under canonical keys and redacts values", () => {
    const args = [
      "storage",
      "cp",
      "private-source",
      "ss:///bucket/private-destination",
      "--workdir",
      tmp.current,
      "--experimental",
      "--remote",
      "--local",
      "-rj=0x10",
      "--recursive",
      "--content-type",
      "private-content-type",
    ];
    const { layer, analytics } = setup(args, `${tmp.current}/.supabase`);
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("TargetSelectorConflictError");
      }
      const events = analytics.captured.filter(({ event }) => event === EventCommandExecuted);
      expect(events).toHaveLength(1);
      expect(events[0]?.properties.flags).toEqual({
        "content-type": "<redacted>",
        experimental: true,
        jobs: "<redacted>",
        local: true,
        recursive: true,
        remote: true,
        workdir: "<redacted>",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layer,
          Stdio.layerTest({ args: Effect.succeed(args) }),
          isolatedHomeLayer(tmp.current),
        ),
      ),
    );
  });
});

describe("storage cp --jobs negative rejection (command-tree wiring)", () => {
  it.effect(
    "rejects --jobs=-1 with the exact ParseUint message, ahead of the experimental gate and the --remote/--local mutex conflict",
    () => {
      const args = [
        "storage",
        "cp",
        "ss:///bucket/a",
        "ss:///bucket/b",
        "--jobs=-1",
        "--remote",
        "--local",
      ];
      const { layer } = setup(args);
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          expect(Option.isSome(failure)).toBe(true);
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).not.toContain("must set the --experimental flag to run this command");
          expect(causeText).not.toContain("TargetSelectorConflictError");
          // `normalizeCause` is the same rendering path `runCli` uses for parse failures.
          expect(normalizeCause(exit.cause).message).toBe(
            'invalid argument "-1" for "-j, --jobs" flag: expected an unsigned integer',
          );
        }
      }).pipe(Effect.provide(layer));
    },
  );

  // `-0` normalizes to negative zero in a numeric check but must still be rejected with its
  // original spelling (`-01`, not `-1`); non-numeric tokens get the same exact message.
  it.effect.each([
    {
      token: "-0",
      message: 'invalid argument "-0" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "-01",
      message: 'invalid argument "-01" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "abc",
      message: 'invalid argument "abc" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "3.5",
      message: 'invalid argument "3.5" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "18446744073709551616",
      message: 'invalid argument "18446744073709551616" for "-j, --jobs" flag: value out of range',
    },
    // The value and error both get shell-escaped, so quotes/backslashes/newlines stay one
    // escaped line, never raw, in stderr.
    {
      token: 'a"b',
      message: 'invalid argument "a\\"b" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "a\\b",
      message: 'invalid argument "a\\\\b" for "-j, --jobs" flag: expected an unsigned integer',
    },
    {
      token: "1\n2",
      message: 'invalid argument "1\\n2" for "-j, --jobs" flag: expected an unsigned integer',
    },
  ])(
    "rejects --jobs=$token at parse time with the exact raw-token message",
    ({ token, message }) => {
      const args = ["storage", "cp", "ss:///bucket/a", "ss:///bucket/b", `--jobs=${token}`];
      const { layer } = setup(args);
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).not.toContain(
            "must set the --experimental flag to run this command",
          );
          expect(normalizeCause(exit.cause).message).toBe(message);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  // `0x10`→16, `010`→octal 8, `1_0`→10: valid base-0 forms that must clear parsing.
  it.effect.each([{ token: "0x10" }, { token: "010" }, { token: "1_0" }])(
    "accepts --jobs=$token (base-0 form) through flag parsing, reaching the experimental gate",
    ({ token }) => {
      const args = ["storage", "cp", "ss:///bucket/a", "ss:///bucket/b", `--jobs=${token}`];
      const { layer } = setup(args);
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "must set the --experimental flag to run this command",
          );
        }
      }).pipe(Effect.provide(layer));
    },
  );

  // Flags are declared ahead of the positionals in cp.command.ts's config record, so a
  // malformed `--jobs` wins even when `src`/`dst` are missing.
  it.effect.each([
    { label: "zero positionals", args: ["storage", "cp", "--jobs=-1"] },
    { label: "one positional", args: ["storage", "cp", "onearg", "--jobs=-1"] },
  ])("rejects --jobs=-1 ahead of missing operands ($label)", ({ args }) => {
    const { layer } = setup(args);
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).not.toContain("MissingArgument");
        expect(normalizeCause(exit.cause).message).toBe(
          'invalid argument "-1" for "-j, --jobs" flag: expected an unsigned integer',
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("still reports the missing operand when --jobs is valid", () => {
    const args = ["storage", "cp", "--jobs=2"];
    const { layer } = setup(args);
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Command.runWith(testRoot, { version: "0.0.0-test" })(args));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(normalizeCause(exit.cause).message).toBe("Missing required argument: src");
      }
    }).pipe(Effect.provide(layer));
  });
});
