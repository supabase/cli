import { V1UpdateABranchConfigOutput } from "@supabase/api/effect";
import { Effect, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchPrompt } from "../branches.prompt.ts";
import { branchRef } from "../../../command-internal/branch-ref.resolver.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { encodeEnv, encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
} from "../../../command-internal/struct-output.encoders.ts";
import { BRANCH_RESPONSE_SHAPE } from "../branches.response-shape.ts";
import { renderBranchesListTable } from "../branches.format.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { branchesUpdate } from "./update.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { parentScopedProjectRef } from "../../../command-internal/target/parent-scoped-project-ref.ts";
import { warnOnStderr } from "../../../shared/output/stderr-warning.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  branchId: Argument.String("name").pipe(
    Argument.withDescription("Branch name or ID to update."),
    Argument.optional,
  ),
  ...projectTargetFlags({ parent: true }),
  name: Flag.String("name").pipe(Flag.withDescription("Rename the preview branch."), Flag.optional),
  gitBranch: Flag.String("git-branch").pipe(
    Flag.withDescription("Change the associated git branch."),
    Flag.optional,
  ),
  // Optional so the handler can distinguish "explicit false" (demote to
  // ephemeral) from "absent".
  persistent: Flag.Boolean("persistent").pipe(
    Flag.withDescription("Switch between ephemeral and persistent branch."),
    Flag.optional,
  ),
  // Kept parsed and hidden so existing scripts get a warning instead of an unknown-flag error;
  // the Management API no longer applies a branch status sent on update.
  status: Flag.String("status").pipe(
    Flag.withDescription("Ignored: branch status can no longer be set."),
    Flag.optional,
    Flag.withHidden,
  ),
  notifyUrl: Flag.String("notify-url").pipe(
    Flag.withDescription("URL to notify when branch is active healthy."),
    Flag.optional,
  ),
} as const;

export type BranchesUpdateFlags = CliCommand.Command.Config.Infer<typeof config>;

type BranchResult = Effect.Success<ReturnType<typeof branchesUpdate>>;

function legacyBranchEncoder(
  flag: V3ResultEncodeContext["outputFlag"],
): ((branch: BranchResult["hookData"]) => string) | undefined {
  switch (flag) {
    case "json":
      return encodeSortedJson;
    case "yaml":
      return (branch) => encodeStructYaml(branch, BRANCH_RESPONSE_SHAPE);
    case "toml":
      return (branch) => encodeStructToml(branch, BRANCH_RESPONSE_SHAPE);
    case "env":
      return (branch) => encodeEnv(branch) + "\n";
    default:
      return undefined;
  }
}
export const branchesUpdateDeclaration = {
  config,
  output: V1UpdateABranchConfigOutput.mapFields((fields) => ({
    ...fields,
    message: Schema.Literal("Updated preview branch"),
  })),
  handler: branchesUpdate,
  resolveProject: (flags: BranchesUpdateFlags) => resolveProjectTarget(flags, { parent: true }),
  hooks: {
    onResultReady: (_: BranchResult, { ux }: ResultReadyContext) =>
      Effect.gen(function* () {
        const flag = Option.getOrUndefined(Option.flatten(yield* Effect.serviceOption(OutputFlag)));
        yield* ux.writeStderrLine("Updated preview branch:", {
          suppressInMachineMode: legacyBranchEncoder(flag) === undefined,
        });
      }),
    onV3ResultEncode: (
      { hookData }: BranchResult,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      const encode = legacyBranchEncoder(outputFlag);
      if (encode) return encode(hookData);
      return format === "text" ? renderBranchesListTable([hookData]) : undefined;
    },
  },
};

const warnStatusIgnored = Effect.fnUntraced(function* (flags: BranchesUpdateFlags) {
  if (Option.isNone(flags.status)) return;
  yield* warnOnStderr("branches update ignores --status; remove it from your scripts.");
});

export const branchesUpdateCommand = Command.make("update", config).pipe(
  withSearchHints({
    intents: [
      "rename a preview branch or change its settings",
      "change the git branch linked to a preview branch",
      "make a branch persistent",
    ],
    keywords: ["rename", "persistent", "edit branch"],
  }),
  Command.withDescription("Update a preview branch by its name or ID."),
  Command.withShortDescription("Update a preview branch"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-update-a-branch-config", kind: "required" }],
        noApiEffectFlags: ["name", "git-branch", "persistent", "status", "notify-url"],
      },
      parentScopedProjectRef,
      projectRefPicker,
      branchPrompt,
      branchRef,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...branchesUpdateDeclaration,
    runtime: managementApiRuntime(["branches", "update"]),
  }),
  // Outermost, so it runs before the management API runtime resolves the access token.
  Command.provideEffectDiscard((flags) => warnStatusIgnored(flags)),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
