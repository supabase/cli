import { Effect, Layer } from "effect";

import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import type { CommandSearch } from "../../../command-search/command-search.service.ts";
import { commandSearchLayer } from "../../../command-search/command-search.layer.ts";
import type { SearchIndexLoadError } from "../../../command-search/errors.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { helpSearchDeclaration, type HelpSearchFlags } from "./search.command.ts";

/** Runs `help search` through the managed executor, on the committed surface unless `search` replaces it. */
export const runHelpSearch = (
  flags: HelpSearchFlags,
  search: Layer.Layer<CommandSearch, SearchIndexLoadError> = commandSearchLayer,
) =>
  CommandExecutor.use((executor) => executor.run(helpSearchDeclaration, flags, search)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["help", "search"])]),
  );
