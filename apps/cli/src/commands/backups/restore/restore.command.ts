import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { Effect, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { backupsRestore } from "./restore.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  timestamp: Flag.Int("timestamp").pipe(
    Flag.withAlias("t"),
    Flag.withDescription("The recovery time target in seconds since epoch."),
    Flag.optional,
  ),
} as const;

export type BackupsRestoreFlags = CliCommand.Command.Config.Infer<typeof config>;

type Result = Effect.Success<ReturnType<typeof backupsRestore>>;
export const backupsRestoreDelivery = {
  config,
  handler: backupsRestore,
  resolveProject: (flags: BackupsRestoreFlags) => resolveProjectTarget(flags),
  output: Schema.Struct({
    project_ref: Schema.String,
    message: Schema.Literal("Started PITR restore"),
  }),
  hooks: {
    onResultReady: ({ output, hookData }: Result, { ux }: ResultReadyContext) =>
      hookData.stderr
        ? ux.writeStderrLine(`Started PITR restore: ${output.project_ref}`)
        : Effect.void,
    onV3ResultEncode: ({ output, hookData }: Result, { outputFlag }: V3ResultEncodeContext) =>
      outputFlag === "json" ? encodeSortedJson(output) : hookData.stderr ? "" : undefined,
  },
};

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
  withManagedHandler({
    ...backupsRestoreDelivery,
    runtime: managementApiRuntime(["backups", "restore"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
