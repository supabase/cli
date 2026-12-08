import { Effect, Layer } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesDeleteDeclaration, type BranchesDeleteFlags } from "./delete.command.ts";

export const runBranchesDelete = (flags: BranchesDeleteFlags) =>
  CommandExecutor.use((executor) =>
    executor.run({ owner: "executor", ...branchesDeleteDeclaration }, flags, Layer.empty),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "delete"])]));
