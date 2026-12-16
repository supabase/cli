import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { Command } from "effect/cli";
import { withDeprecated } from "../../../../command-internal/command-access-policy.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbCacheHit } from "./cache-hit.handler.ts";
import {
  INSPECT_DB_FLAGS,
  INSPECT_DB_PERMISSIONS,
  type InspectDbFlags,
  inspectDbDeclaration,
  withInspectDbTargetPolicy,
} from "../inspect-db-command.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";

export const inspectDbCacheHitCommand = Command.make("cache-hit", INSPECT_DB_FLAGS).pipe(
  Command.withDescription(
    'Show cache hit rates for tables and indices. Deprecated: use "db-stats" instead.',
  ),
  Command.withShortDescription("Show cache hit rates"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("cache-hit"),
    handler: (flags: InspectDbFlags) => inspectDbCacheHit(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
  withDeprecated,
);
