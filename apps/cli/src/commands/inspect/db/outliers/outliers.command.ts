import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { withSidebar } from "../../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbOutliers } from "./outliers.handler.ts";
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

export const inspectDbOutliersCommand = Command.make("outliers", INSPECT_DB_FLAGS).pipe(
  withSearchHints({
    intents: [
      "find which queries are slowest overall",
      "find queries using the most total time",
      "top time-consuming queries from pg_stat_statements",
    ],
    keywords: ["slow queries", "expensive", "slowest"],
  }),
  withSidebar({ title: "Show queries ordered by total execution time" }),
  Command.withDescription("Show queries from pg_stat_statements ordered by total execution time."),
  Command.withShortDescription("Show query outliers by time"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("outliers"),
    handler: (flags: InspectDbFlags) => inspectDbOutliers(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
