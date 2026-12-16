import { Effect, Layer } from "effect";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { isMachineResourceFormat } from "../../shared/output/resource-format.ts";

export function branchProvisioningRuntime(command: "create" | "disable") {
  const runtime = managementApiRuntime(["branches", command]);
  // -o json, yaml, toml and env run the operation in text mode. Keep its target
  // local so the outer machine error omits it. -o pretty preserves an explicit --output-format.
  const errorContext = Layer.unwrap(
    Effect.map(OutputFlag, (flag) =>
      isMachineResourceFormat(flag) ? Layer.fresh(machineErrorContextLayer) : Layer.empty,
    ),
  );
  return {
    required: Layer.merge(runtime.required, errorContext),
    completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
  };
}
