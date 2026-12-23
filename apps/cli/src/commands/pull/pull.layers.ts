import { Layer } from "effect";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import {
  migraRuntimeLayer,
  pgDeltaCommandRuntimeLayer,
  pgDeltaDbConfigRuntimeLayer,
} from "../../command-internal/pgdelta-engine-runtime.layer.ts";

// Use only the eager API stack, not db pull's second, lazy API factory.
const api = managementApiRuntime(["pull"]);
export const pullRuntime = {
  required: Layer.mergeAll(
    api.required,
    pgDeltaDbConfigRuntimeLayer,
    migraRuntimeLayer,
    stdinLayer,
  ).pipe(Layer.provideMerge(pgDeltaCommandRuntimeLayer)),
  // The executor still needs the partial aggregate when it reports a failed step.
  completion: Layer.merge(
    commandProjectLayer.pipe(Layer.provideMerge(api.completion)),
    machineErrorContextLayer,
  ),
};
