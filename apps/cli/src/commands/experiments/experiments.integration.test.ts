import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import {
  mockCommandSettings,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withConfigEnv,
} from "../../../tests/helpers/command-mocks.ts";
import { mockOutput } from "../../../tests/helpers/mocks.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import {
  ExperimentsConfigWriteError,
  ExperimentsOutputFlagUnsupportedError,
  ExperimentsProjectNotFoundError,
} from "./experiments.errors.ts";
import { setExperiment } from "./experiments.shared.ts";
import { experimentsList } from "./list/list.handler.ts";

const tempRoot = useTempWorkdir("supabase-experiments-int-");

function setup(format: "text" | "json" = "text", outputFlag?: "yaml") {
  const out = mockOutput({ format });
  const telemetry = mockTelemetryStateTracked();
  const layer = Layer.mergeAll(
    BunServices.layer,
    out.layer,
    telemetry.layer,
    mockCommandSettings({ workdir: tempRoot.current, explicitWorkdir: true }),
    Layer.succeed(CliArgs, { args: [] }),
    Layer.succeed(OutputFlag, Option.fromUndefinedOr(outputFlag)),
  );
  return { layer, out, telemetry };
}

const writeConfig = (name: "config.toml" | "config.json", text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(tempRoot.current, "supabase");
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, name), text);
  });

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const readConfig = (name: "config.toml" | "config.json") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFileString(path.join(tempRoot.current, "supabase", name));
  });

describe("experiments enable/disable", () => {
  it.effect(
    "adds the experiment table to a config that has none, keeping the rest of the file",
    () => {
      const { layer, out, telemetry } = setup();
      return Effect.gen(function* () {
        yield* writeConfig("config.toml", '# mine\nproject_id = "demo"\n');

        yield* setExperiment("compute", true);

        expect(yield* readConfig("config.toml")).toBe(
          '# mine\nproject_id = "demo"\n\n[experimental.compute]\nenabled = true\n',
        );
        expect(out.stdoutText).toBe("Enabled the compute experiment in supabase/config.toml.\n");
        expect(telemetry.flushCount).toBe(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rewrites the deprecated boolean form in place", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig("config.toml", "[experimental]\ncompute = false # opt in\n");

      yield* setExperiment("compute", true);

      expect(yield* readConfig("config.toml")).toBe(
        "[experimental]\ncompute.enabled = true # opt in\n",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "leaves the file untouched and reports no change when the setting already matches",
    () => {
      const { layer, out } = setup("json");
      const source = "[experimental.stack]\nenabled = false\n";
      return Effect.gen(function* () {
        yield* writeConfig("config.toml", source);

        yield* setExperiment("stack", false);

        expect(yield* readConfig("config.toml")).toBe(source);
        expect(yield* parseJson(out.stdoutText)).toEqual({
          experiment: "stack",
          enabled: false,
          changed: false,
          config_path: "supabase/config.toml",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("writes JSON project configs", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(
        "config.json",
        '{\n  "experimental": { "warehouse": { "enabled": true } }\n}\n',
      );

      yield* setExperiment("warehouse", false);

      expect(yield* parseJson(yield* readConfig("config.json"))).toEqual({
        experimental: { warehouse: { enabled: false } },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("warns when a shell variable overrides the written setting", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* writeConfig("config.toml", 'project_id = "demo"\n');

      yield* withConfigEnv(
        { SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: "0" },
        setExperiment("compute", true),
      );

      expect(out.messages).toContainEqual({
        type: "warn",
        message:
          "SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED is set in your environment and overrides this setting; unset it to use supabase/config.toml.",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects -o before touching the config", () => {
    const { layer } = setup("text", "yaml");
    const source = 'project_id = "demo"\n';
    return Effect.gen(function* () {
      yield* writeConfig("config.toml", source);

      const error = yield* setExperiment("compute", true).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ExperimentsOutputFlagUnsupportedError);
      expect(yield* readConfig("config.toml")).toBe(source);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails without a project config", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const error = yield* setExperiment("compute", true).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ExperimentsProjectNotFoundError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a config shape it cannot edit and leaves the file alone", () => {
    const { layer } = setup();
    const source = "[experimental]\ncompute = { enabled = false }\n";
    return Effect.gen(function* () {
      yield* writeConfig("config.toml", source);

      const error = yield* setExperiment("compute", true).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ExperimentsConfigWriteError);
      expect(error).toMatchObject({
        suggestion: "Set [experimental.compute] enabled = true in supabase/config.toml yourself.",
      });
      expect(yield* readConfig("config.toml")).toBe(source);
    }).pipe(Effect.provide(layer));
  });
});

describe("experiments list", () => {
  it.effect("reports each experiment with the tier that decided it", () => {
    const { layer, out } = setup("json");
    return Effect.gen(function* () {
      yield* writeConfig("config.toml", "[experimental.compute]\nenabled = true\n");

      yield* withConfigEnv({ SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" }, experimentsList());

      expect(yield* parseJson(out.stdoutText)).toEqual([
        { name: "compute", enabled: true, source: "config" },
        {
          name: "stack",
          enabled: true,
          source: "shell",
          env_name: "SUPABASE_EXPERIMENTAL_STACK_ENABLED",
        },
        { name: "warehouse", enabled: false, source: "default" },
      ]);
    }).pipe(Effect.provide(layer));
  });
});
