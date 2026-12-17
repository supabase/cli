import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { Context, Effect, Schema } from "effect";
import { MachineErrorContext } from "../../../shared/output/machine-error-context.service.ts";
import { Output } from "../../../shared/output/output.service.ts";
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
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";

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
  resolveProject: Effect.fnUntraced(function* (flags: BackupsRestoreFlags) {
    const resolve = resolveProjectTarget(flags);
    // A legacy -o override can select text locally while the root still writes a machine error.
    // Keep the resolved target out of that envelope, as it was before managed delivery.
    return yield* (yield* Output).format === "text"
      ? resolve.pipe(
          Effect.updateContext((context: Context.Context<Effect.Services<typeof resolve>>) =>
            Context.omit(MachineErrorContext)(context),
          ),
        )
      : resolve;
  }),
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
);
