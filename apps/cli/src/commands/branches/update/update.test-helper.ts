import { Effect, Layer } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesUpdateDeclaration, type BranchesUpdateFlags } from "./update.command.ts";

export const runBranchesUpdate = (flags: BranchesUpdateFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(branchesUpdateDeclaration, flags, Layer.empty),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "update"])]));
