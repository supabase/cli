import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Option, Schema } from "effect";

import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { CLI_VERSION, PG_DELTA_VERSION } from "../../shared/cli/version.ts";
import {
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  useTempWorkdir,
} from "../../../tests/helpers/command-mocks.ts";
import { mockOutput } from "../../../tests/helpers/mocks.ts";
import { VersionOutputFlagUnsupportedError } from "./version.errors.ts";
import { version } from "./version.handler.ts";

const tempRoot = useTempWorkdir("supabase-version-int-");

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: (typeof GLOBAL_OUTPUT_FORMATS)[number];
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const layer = buildTestRuntime({
    out,
    api: mockCommandPlatformApi(),
    cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });
  return { layer, out };
}

function findError(exit: Exit.Exit<unknown, unknown>): unknown {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) return undefined;
  return Option.getOrUndefined(Cause.findErrorOption(exit.cause));
}

describe("version integration", () => {
  it.effect("renders CLI and bundled pg-delta versions in text mode", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* version({});
      expect(out.stdoutText).toBe(`cli: ${CLI_VERSION}\npg-delta: ${PG_DELTA_VERSION}\n`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits CLI and bundled pg-delta versions for --output-format json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* version({});
      const payload: unknown = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
        out.stdoutText,
      );
      expect(payload).toEqual({
        cli: CLI_VERSION,
        "pg-delta": PG_DELTA_VERSION,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects the legacy -o/--output flag", () => {
    const { layer } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(version({}));
      const error = findError(exit);
      expect(error).toBeInstanceOf(VersionOutputFlagUnsupportedError);
    }).pipe(Effect.provide(layer));
  });
});
