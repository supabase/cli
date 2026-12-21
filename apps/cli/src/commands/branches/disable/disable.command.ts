import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { branchProvisioningRuntime } from "../branches.provisioning-runtime.ts";
import { Effect, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { branchesDisable } from "./disable.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { parentScopedProjectRef } from "../../../command-internal/target/parent-scoped-project-ref.ts";

const config = {
  ...projectTargetFlags({ parent: true }),
} as const;

export type BranchesDisableFlags = CliCommand.Command.Config.Infer<typeof config>;

export const branchesDisableDeclaration = {
  config,
  handler: branchesDisable,
  output: Schema.Struct({
    project_ref: Schema.String,
    message: Schema.Literal("Disabled preview branching for project"),
  }),
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof branchesDisable>>,
      { ux }: ResultReadyContext,
    ) => ux.writeStdoutLine(() => `${output.message}: ${output.project_ref}`),
  },
};
export const branchesDisableCommand = Command.make("disable", config).pipe(
  Command.withDescription("Disable preview branching for the linked project."),
  Command.withShortDescription("Disable preview branching"),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-disable-preview-branching", kind: "required" }] },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...branchesDisableDeclaration,
    runtime: branchProvisioningRuntime("disable"),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
