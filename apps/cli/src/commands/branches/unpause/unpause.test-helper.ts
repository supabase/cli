import { Effect, Layer } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesUnpauseDeclaration, type BranchesUnpauseFlags } from "./unpause.command.ts";

export const runBranchesUnpause = (flags: BranchesUnpauseFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(branchesUnpauseDeclaration, flags, Layer.empty),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "unpause"])]));
