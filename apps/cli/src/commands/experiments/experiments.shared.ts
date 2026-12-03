import { findCliProjectPaths } from "@supabase/config/effect/io";
import {
  applyConfigEdits,
  cliConfigFormatForPath,
  writeCliConfigDocumentText,
} from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path } from "effect";

import { configDisplayPath, configSetting } from "../../command-internal/config-advice.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import {
  type ExperimentalFeature,
  resolveExperimentalFeatureWithSource,
} from "../../shared/config/experimental-feature.ts";
import { Output } from "../../shared/output/output.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import {
  ExperimentsConfigWriteError,
  ExperimentsOutputFlagUnsupportedError,
  ExperimentsProjectNotFoundError,
} from "./experiments.errors.ts";

export const rejectOutputFlag = Effect.fnUntraced(function* (command: string) {
  const outputFlag = yield* OutputFlag;
  if (Option.isSome(outputFlag)) {
    return yield* new ExperimentsOutputFlagUnsupportedError({
      message: unsupportedOutputFlagMessage(command),
    });
  }
});

/**
 * Writes `[experimental.<feature>] enabled = <enabled>` to the project config, rewriting the
 * deprecated `experimental.<feature> = <bool>` form in place.
 */
export const setExperiment = Effect.fn("experiments.set")(function* (
  feature: ExperimentalFeature,
  enabled: boolean,
) {
  const output = yield* Output;
  const settings = yield* CommandSettings;
  const telemetryState = yield* TelemetryState;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workdir = settings.workdir;
  const verb = enabled ? "enable" : "disable";

  yield* Effect.gen(function* () {
    yield* rejectOutputFlag(`experiments ${verb}`);

    const project = yield* findCliProjectPaths(workdir, { search: false });
    if (project === null) {
      return yield* new ExperimentsProjectNotFoundError({
        message: `no Supabase project config found in ${workdir}`,
        suggestion: "Run `supabase init` to create one, or pass --workdir.",
      });
    }
    const format = cliConfigFormatForPath(project.configPath);
    const displayPath = configDisplayPath(path, workdir, project.configPath);
    const manualFix = `Set ${configSetting(format, `experimental.${feature}`, "enabled", String(enabled))} in ${displayPath} yourself.`;

    const source = yield* fs.readFileString(project.configPath).pipe(
      Effect.mapError(
        (cause) =>
          new ExperimentsConfigWriteError({
            message: `failed to read ${displayPath}: ${cause.message}`,
            suggestion: manualFix,
          }),
      ),
    );
    const outcome = applyConfigEdits(source, format, [
      { path: ["experimental", feature, "enabled"], value: enabled },
    ]);
    if (outcome.kind === "refused") {
      return yield* new ExperimentsConfigWriteError({
        message: `cannot update ${displayPath}: ${outcome.refusal.detail}`,
        suggestion: manualFix,
      });
    }

    const changed = outcome.text !== source;
    yield* Effect.annotateCurrentSpan({
      "experiments.feature": feature,
      "config.changed": changed,
    });
    if (changed) {
      yield* writeCliConfigDocumentText(project.configPath, outcome.text).pipe(
        Effect.mapError(
          (cause) =>
            new ExperimentsConfigWriteError({
              message: `failed to write ${displayPath}: ${cause.message}`,
              suggestion: manualFix,
            }),
        ),
      );
    }

    const resolved = yield* resolveExperimentalFeatureWithSource({
      feature,
      configValue: Effect.succeed(enabled),
    }).pipe(Effect.option);
    if (
      Option.isSome(resolved) &&
      resolved.value.source.tier === "shell" &&
      resolved.value.enabled !== enabled
    ) {
      yield* output.warn(
        `${resolved.value.source.envName} is set in your environment and overrides this setting; unset it to use ${displayPath}.`,
      );
    }

    if (output.format !== "text") {
      yield* output.result({
        experiment: feature,
        enabled,
        changed,
        config_path: displayPath,
      });
      return;
    }
    const state = enabled ? "enabled" : "disabled";
    yield* output.raw(
      changed
        ? `${enabled ? "Enabled" : "Disabled"} the ${feature} experiment in ${displayPath}.\n`
        : `The ${feature} experiment is already ${state} in ${displayPath}.\n`,
    );
  }).pipe(Effect.ensuring(telemetryState.flush));
});
