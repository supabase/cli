import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer } from "effect";
import { CliOutput, Command } from "effect/cli";

import { textCliOutputFormatter } from "../../../shared/output/text-formatter.ts";
import { GLOBAL_FLAGS } from "../../../command-internal/global-flags.ts";
import { mockOutput, mockTelemetryRuntime } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  isolatedHomeLayer,
  mockCommandSettings,
  mockCommandPlatformApi,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { tracesCommand } from "./traces.command.ts";

// `lazyManagementApiRuntimeLayer` defers access-token resolution until a handler branch actually
// reaches the Management API (see traces.command.ts / traces.handler.ts); these tests prove that
// through the real command tree, with no ambient credentials, so a malformed `--trace-id` is never
// masked by an unrelated `AccessTokenRequiredError`.

const tempRoot = useTempWorkdir("supabase-traces-credential-order-int-");

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([tracesCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

function setup() {
  const out = mockOutput({ format: "text" });
  const api = mockCommandPlatformApi({ response: { status: 200, body: { data: [], meta: {} } } });
  const runtime = buildTestRuntime({
    out,
    api,
    cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
    // No ambient token or keyring entry: the only way these tests can pass is if validation
    // precedes credential resolution.
    runtimeInfo: isolatedHomeLayer(tempRoot.current, { SUPABASE_NO_KEYRING: "1" }),
  });
  const layer = Layer.mergeAll(
    runtime,
    CliOutput.layer(textCliOutputFormatter()),
    mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
  );
  return { layer, api };
}

describe("traces credential resolution order", () => {
  it.effect("rejects a malformed --trace-id without resolving credentials", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Command.runWith(testRoot, { version: "0.0.0-test" })([
          "traces",
          "--experimental",
          "--trace-id",
          "bad",
        ]),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const message = Cause.pretty(exit.cause);
        expect(message).toContain("TracesInvalidTraceIdError");
        expect(message).not.toContain("AccessTokenRequiredError");
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("still requires credentials for a well-formed --trace-id", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Command.runWith(testRoot, { version: "0.0.0-test" })([
          "traces",
          "--experimental",
          "--trace-id",
          "4bf92f3577b34da6a3ce929d0e0e4736",
        ]),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("AccessTokenRequiredError");
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
});
