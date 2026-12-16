import { withManagedHandler } from "../../../../command-internal/command-executor.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { inspectDbCollationDrift } from "./collation-drift.handler.ts";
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

export const inspectDbCollationDriftCommand = Command.make(
  "collation-drift",
  INSPECT_DB_FLAGS,
).pipe(
  withSearchHints({
    intents: [
      "indexes corrupted after OS or glibc upgrade",
      "fix wrong sort order or missing rows after a postgres upgrade",
      "reindex after collation version change",
    ],
    keywords: ["glibc", "icu", "reindex", "amcheck"],
  }),
  Command.withDescription(
    `Show indexes affected by collation version drift, with the fix workflow.

Postgres stores btree indexes on text columns in sorted order, using rules from
the system collation library (glibc or ICU). When that library is upgraded the
rules can change, and indexes built under the old rules are no longer correctly
ordered. Postgres reports no error: queries may quietly return missing rows,
sort incorrectly, or let duplicates past a unique constraint.

The output lists the affected indexes and the exact statements to verify
(amcheck), rebuild (REINDEX CONCURRENTLY), and record the new version — in the
order they must be run. This command itself is read-only.`,
  ),
  Command.withShortDescription("Show indexes affected by collation version drift"),
  withPermissions(INSPECT_DB_PERMISSIONS),
  withManagedHandler({
    ...inspectDbDeclaration("collation-drift"),
    handler: (flags: InspectDbFlags) => inspectDbCollationDrift(flags),
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(INSPECT_DB_FLAGS),
  withInspectDbTargetPolicy,
);
