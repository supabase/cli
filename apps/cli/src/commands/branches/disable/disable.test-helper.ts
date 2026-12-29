import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { Effect } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesDisableDeclaration, type BranchesDisableFlags } from "./disable.command.ts";

export const runBranchesDisable = (flags: BranchesDisableFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(branchesDisableDeclaration, flags, commandProjectLayer),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "disable"])]));
