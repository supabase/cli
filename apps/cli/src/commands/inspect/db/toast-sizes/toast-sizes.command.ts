import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbToastSizes } from "./toast-sizes.handler.ts";
import {
  INSPECT_DB_FLAGS,
  INSPECT_DB_PERMISSIONS,
  type InspectDbFlags,
  inspectDbDeclaration,
  withInspectDbTargetPolicy,
} from "../inspect-db-command.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { withSearchHints } from "../../../../command-search/surface/search-hints.ts";

export const inspectDbToastSizesCommand = Command.make("toast-sizes", INSPECT_DB_FLAGS).pipe(
  withSearchHints({
    intents: [
      "find tables with large TOAST storage",
      "see how much space big text, json or bytea columns use",
      "check dead chunks in toast tables",
    ],
    keywords: ["toast", "jsonb", "large columns"],
  }),
  Command.withDescription("Show TOAST table sizes and dead chunk counts for user tables."),
  Command.withShortDescription("Show TOAST table sizes and dead chunk counts"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("toast-sizes"),
    handler: (flags: InspectDbFlags) => inspectDbToastSizes(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
