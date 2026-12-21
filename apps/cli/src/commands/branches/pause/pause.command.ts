import { Schema } from "effect";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchPrompt } from "../branches.prompt.ts";
import { branchRef } from "../../../command-internal/branch-ref.resolver.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { branchesPause } from "./pause.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { parentScopedProjectRef } from "../../../command-internal/target/parent-scoped-project-ref.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription("Branch name or ID to pause."),
    Argument.optional,
  ),
  ...projectTargetFlags({ parent: true }),
} as const;

export type BranchesPauseFlags = CliCommand.Command.Config.Infer<typeof config>;

export const branchesPauseDeclaration = {
  config,
  output: Schema.Struct({}),
  handler: branchesPause,
  resolveProject: (flags: BranchesPauseFlags) => resolveProjectTarget(flags, { parent: true }),
  hooks: { onV3ResultEncode: () => "" },
};

export const branchesPauseCommand = Command.make("pause", config).pipe(
  withSearchHints({
    intents: [
      "pause a preview branch I am not using",
      "suspend a preview environment",
      "put a branch to sleep",
    ],
    keywords: ["suspend", "hibernate"],
  }),
  Command.withDescription("Pause a preview branch."),
  Command.withShortDescription("Pause a preview branch"),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-pause-a-project", kind: "required" }] },
      parentScopedProjectRef,
      projectRefPicker,
      branchPrompt,
      branchRef,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...branchesPauseDeclaration,
    runtime: managementApiRuntime(["branches", "pause"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
