import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { Effect } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { branchesCreateDeclaration, type BranchesCreateFlags } from "./create.command.ts";

export const runBranchesCreate = (flags: BranchesCreateFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(branchesCreateDeclaration, flags, commandProjectLayer),
  ).pipe(Effect.provide([commandExecutorLayer, commandRuntimeLayer(["branches", "create"])]));
