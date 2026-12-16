import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { withSidebar } from "../../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbReplicationSlots } from "./replication-slots.handler.ts";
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

export const inspectDbReplicationSlotsCommand = Command.make(
  "replication-slots",
  INSPECT_DB_FLAGS,
).pipe(
  withSearchHints({
    intents: [
      "check logical replication lag",
      "find stuck or inactive replication slots",
      "replication slot is retaining WAL and filling disk",
    ],
    keywords: ["slot", "realtime"],
  }),
  withSidebar({ title: "Show information about replication slots" }),
  Command.withDescription("Show information about replication slots on the database."),
  Command.withShortDescription("Show replication slots"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("replication-slots"),
    handler: (flags: InspectDbFlags) => inspectDbReplicationSlots(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
