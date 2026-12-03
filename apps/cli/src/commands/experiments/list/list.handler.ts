import { Effect } from "effect";

import { CommandSettings } from "../../../config/command-settings.service.ts";
import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureSource,
  readExperimentalFeatureConfigAt,
  resolveExperimentalFeatureWithSource,
} from "../../../shared/config/experimental-feature.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { rejectOutputFlag } from "../experiments.shared.ts";

const sourceLabel = (source: ExperimentalFeatureSource): string =>
  source.tier === "shell" ? source.envName : source.tier;

export const experimentsList = Effect.fn("experiments.list")(function* () {
  const output = yield* Output;
  const settings = yield* CommandSettings;
  const telemetryState = yield* TelemetryState;

  yield* Effect.gen(function* () {
    yield* rejectOutputFlag("experiments list");

    const experiments = yield* Effect.forEach(EXPERIMENTAL_FEATURES, (feature) =>
      resolveExperimentalFeatureWithSource({
        feature,
        configValue: readExperimentalFeatureConfigAt(feature, settings.workdir),
      }).pipe(Effect.map(({ enabled, source }) => ({ name: feature, enabled, source }))),
    );

    if (output.format !== "text") {
      yield* output.result(
        experiments.map(({ name, enabled, source }) => ({
          name,
          enabled,
          source: source.tier,
          ...(source.tier === "shell" ? { env_name: source.envName } : {}),
        })),
      );
      return;
    }

    const width = Math.max(...experiments.map(({ name }) => name.length));
    for (const { name, enabled, source } of experiments) {
      const state = enabled ? "enabled " : "disabled";
      yield* output.raw(`${name.padEnd(width)}  ${state}  (${sourceLabel(source)})\n`);
    }
  }).pipe(Effect.ensuring(telemetryState.flush));
});
