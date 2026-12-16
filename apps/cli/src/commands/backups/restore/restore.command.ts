import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { backupsRestore } from "./restore.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-search/surface/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  timestamp: Flag.Int("timestamp").pipe(
    Flag.withAlias("t"),
    Flag.withDescription("The recovery time target in seconds since epoch."),
    Flag.optional,
  ),
} as const;

export type BackupsRestoreFlags = CliCommand.Command.Config.Infer<typeof config>;

export const backupsRestoreCommand = Command.make("restore", config).pipe(
  withSearchHints({
    intents: [
      "roll my database back to an earlier point in time",
      "undo a bad change by going back to a past timestamp",
      "recover the project from a Unix epoch recovery time",
    ],
    keywords: ["pitr", "point-in-time recovery", "rollback", "recovery", "epoch"],
  }),
  Command.withDescription("Restore to a specific timestamp using PITR"),
  Command.withShortDescription("Restore to a specific timestamp using PITR"),
  Command.withExamples([
    {
      command: "supabase backups restore --timestamp 1707407047",
      description: "Restore to the given Unix epoch timestamp",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-restore-pitr-backup", kind: "required" }],
        noApiEffectFlags: ["timestamp"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    backupsRestore(flags).pipe(
      withCommandTelemetry({ flags, aliasConfig: config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(managementApiRuntimeLayer(["backups", "restore"])),
  withTargetPolicy({ group: "hosted", consent: "no" }),
);
