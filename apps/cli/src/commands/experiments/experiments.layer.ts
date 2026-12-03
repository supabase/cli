import { Layer } from "effect";

import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";

export const experimentsRuntimeLayer = (commandPath: ReadonlyArray<string>) =>
  Layer.mergeAll(
    commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer)),
    telemetryStateLayer,
    commandRuntimeLayer(commandPath),
  );
