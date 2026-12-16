import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { withSidebar } from "../../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbLongRunningQueries } from "./long-running-queries.handler.ts";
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

export const inspectDbLongRunningQueriesCommand = Command.make(
  "long-running-queries",
  INSPECT_DB_FLAGS,
).pipe(
  withSearchHints({
    intents: [
      "find queries that have been running for a long time",
      "find stuck or hanging queries",
      "see queries running longer than 5 minutes right now",
    ],
    keywords: ["hanging", "active queries"],
  }),
  withSidebar({ title: "Show long running queries" }),
  Command.withDescription("Show currently running queries running for longer than 5 minutes."),
  Command.withShortDescription("Show long-running queries"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("long-running-queries"),
    handler: (flags: InspectDbFlags) => inspectDbLongRunningQueries(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
