import { Layer } from "effect";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { dbReadLayer } from "../shared/db-read.layer.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";

const completion = Layer.merge(dbReadLayer, commandRuntimeLayer(["db", "lint"]));

export const dbLintRuntime = {
  required: Layer.empty,
  completion: commandProjectLayer.pipe(Layer.provideMerge(completion)),
};
