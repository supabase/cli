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

// `traces` doesn't register its own `outputFormats` with `withCommandTelemetry`, so an out-of-set
// value (e.g. `csv`) is rejected with "must be one of [ env | pretty | json | toml | yaml ]" —
// which wrongly implies those values ARE accepted — while an in-set value (e.g. `json`) reaches
// the handler's own unconditional rejection instead. Both must produce the same "not supported"
// message, so neither implies the other value would have worked.

const tempRoot = useTempWorkdir("supabase-traces-output-flag-int-");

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
    runtimeInfo: isolatedHomeLayer(tempRoot.current, { SUPABASE_NO_KEYRING: "1" }),
  });
  const layer = Layer.mergeAll(
    runtime,
    CliOutput.layer(textCliOutputFormatter()),
    mockTelemetryRuntime({ configDir: `${tempRoot.current}/.supabase` }),
  );
  return { layer, api };
}

describe("traces -o/--output messaging", () => {
  for (const value of ["csv", "json"]) {
    it.effect(`-o ${value} reports the flag itself as unsupported`, () => {
      const { layer, api } = setup();
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Command.runWith(testRoot, { version: "0.0.0-test" })([
            "traces",
            "--experimental",
            "--trace-id",
            "4bf92f3577b34da6a3ce929d0e0e4736",
            "-o",
            value,
          ]),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const message = Cause.pretty(exit.cause);
          expect(message).toContain("TracesOutputFlagUnsupportedError");
          expect(message).toContain("--output-format json|stream-json");
          expect(message).not.toContain("must be one of");
          expect(message).not.toContain("AccessTokenRequiredError");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    });
  }
});
