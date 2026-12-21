import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { V1ListAllBranchesOutput } from "@supabase/api/effect";
import { Schema, type Effect } from "effect";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
} from "../../../command-internal/struct-output.encoders.ts";
import { BRANCHES_LIST_SHAPE, BRANCHES_TOML_WRAPPER_SHAPE } from "../branches.response-shape.ts";
import { renderBranchesListTable } from "../branches.format.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { branchesList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { parentScopedProjectRef } from "../../../command-internal/target/parent-scoped-project-ref.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags({ parent: true }),
} as const;

export type BranchesListFlags = CliCommand.Command.Config.Infer<typeof config>;

// Branch management endpoints take the parent ref even when a preview branch is linked.
const resolveBranchesListProject = (flags: BranchesListFlags) =>
  resolveProjectTarget(flags, { parent: true });

export const branchesListDelivery = {
  config,
  handler: branchesList,
  resolveProject: resolveBranchesListProject,
  output: Schema.Struct({ branches: V1ListAllBranchesOutput, message: Schema.Literal("") }),
  hooks: {
    onV3ResultEncode: (
      {
        output: { branches },
        hookData: { activeRef },
      }: Effect.Success<ReturnType<typeof branchesList>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeSortedJson(branches);
      if (outputFlag === "yaml") return encodeStructYaml(branches, BRANCHES_LIST_SHAPE);
      if (outputFlag === "toml")
        return encodeStructToml(
          { branches: branches.length ? branches : undefined },
          BRANCHES_TOML_WRAPPER_SHAPE,
        );
      return format === "text" ? renderBranchesListTable(branches, activeRef) : undefined;
    },
  },
};

export const branchesListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see all my preview branches",
      "show which branches exist and their status",
      "find a branch id or name",
    ],
    keywords: ["show branches"],
  }),
  Command.withDescription("List all preview branches of the linked project."),
  Command.withShortDescription("List all preview branches"),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-branches", kind: "required" }] },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...branchesListDelivery,
    runtime: managementApiRuntime(["branches", "list"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
