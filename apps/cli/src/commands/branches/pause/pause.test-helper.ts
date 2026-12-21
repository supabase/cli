import { Effect, Layer } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesPauseDeclaration, type BranchesPauseFlags } from "./pause.command.ts";

export const runBranchesPause = (flags: BranchesPauseFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(branchesPauseDeclaration, flags, Layer.empty),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "pause"])]));
