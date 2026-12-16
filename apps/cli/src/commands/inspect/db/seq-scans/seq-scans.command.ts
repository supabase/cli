import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { Command } from "effect/cli";
import { withDeprecated } from "../../../../command-internal/command-access-policy.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbSeqScans } from "./seq-scans.handler.ts";
import {
  INSPECT_DB_FLAGS,
  INSPECT_DB_PERMISSIONS,
  type InspectDbFlags,
  inspectDbDeclaration,
  withInspectDbTargetPolicy,
} from "../inspect-db-command.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";

export const inspectDbSeqScansCommand = Command.make("seq-scans", INSPECT_DB_FLAGS).pipe(
  Command.withDescription(
    'Show number of sequential scans recorded against all tables. Deprecated: use "index-stats" instead.',
  ),
  Command.withShortDescription("Show sequential scans"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("seq-scans"),
    handler: (flags: InspectDbFlags) => inspectDbSeqScans(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
  withDeprecated,
);
