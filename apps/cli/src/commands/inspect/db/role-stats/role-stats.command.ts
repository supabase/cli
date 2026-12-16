import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { withSidebar } from "../../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbRoleStats } from "./role-stats.handler.ts";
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

export const inspectDbRoleStatsCommand = Command.make("role-stats", INSPECT_DB_FLAGS).pipe(
  withSearchHints({
    intents: [
      "see how many connections each role has",
      "check connection count per database user",
      "find which role is using up connections",
    ],
    keywords: ["connections", "max connections"],
  }),
  withSidebar({ title: "Show number of active connections" }),
  Command.withDescription("Show information about roles on the database."),
  Command.withShortDescription("Show role stats"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("role-stats"),
    handler: (flags: InspectDbFlags) => inspectDbRoleStats(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
