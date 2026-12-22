import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { branchProvisioningRuntime } from "../branches.provisioning-runtime.ts";
import { Effect, Schema } from "effect";
import { V1CreateABranchOutput } from "@supabase/api/effect";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { encodeEnv, encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
} from "../../../command-internal/struct-output.encoders.ts";
import { BRANCH_RESPONSE_SHAPE } from "../branches.response-shape.ts";
import { renderBranchesListTable } from "../branches.format.ts";
import { branchesCreate } from "./create.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { parentScopedProjectRef } from "../../../command-internal/target/parent-scoped-project-ref.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const BRANCH_REGIONS = [
  "ap-east-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ca-central-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
] as const;

const BRANCH_SIZES = [
  "large",
  "medium",
  "micro",
  "12xlarge",
  "16xlarge",
  "24xlarge",
  "24xlarge_high_memory",
  "24xlarge_optimized_cpu",
  "24xlarge_optimized_memory",
  "2xlarge",
  "48xlarge",
  "48xlarge_high_memory",
  "48xlarge_optimized_cpu",
  "48xlarge_optimized_memory",
  "4xlarge",
  "8xlarge",
  "small",
  "xlarge",
] as const;

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription("Name for the new branch."),
    Argument.optional,
  ),
  ...projectTargetFlags({ parent: true }),
  region: Flag.Literals("region", BRANCH_REGIONS).pipe(
    Flag.withDescription("Select a region to deploy the branch database."),
    Flag.optional,
  ),
  size: Flag.Literals("size", BRANCH_SIZES).pipe(
    Flag.withDescription("Select a desired instance size for the branch database."),
    Flag.optional,
  ),
  // Optional so the handler can distinguish "flag explicitly set false" from "flag absent":
  // `--persistent`/`--no-persistent` set `Option.some(true|false)`; absent stays `Option.none()`.
  persistent: Flag.Boolean("persistent").pipe(
    Flag.withDescription("Whether to create a persistent branch."),
    Flag.optional,
  ),
  withData: Flag.Boolean("with-data").pipe(
    Flag.withDescription("Whether to clone production data to the branch database."),
    Flag.optional,
  ),
  notifyUrl: Flag.String("notify-url").pipe(
    Flag.withDescription("URL to notify when branch is active healthy."),
    Flag.optional,
  ),
  gitBranch: Flag.String("git-branch").pipe(
    Flag.withDescription("Associate a git branch with the new preview branch."),
    Flag.optional,
  ),
} as const;

export type BranchesCreateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const branchesCreateDeclaration = {
  config,
  handler: branchesCreate,
  output: Schema.Struct({
    ...V1CreateABranchOutput.fields,
    message: Schema.Literal("Created preview branch"),
  }),
  hooks: {
    onV3ResultEncode: (
      { hookData: branch }: Effect.Success<ReturnType<typeof branchesCreate>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      const header = "Created preview branch:\n";
      if (outputFlag === "json") return header + encodeSortedJson(branch);
      if (outputFlag === "yaml") return header + encodeStructYaml(branch, BRANCH_RESPONSE_SHAPE);
      if (outputFlag === "toml") return header + encodeStructToml(branch, BRANCH_RESPONSE_SHAPE);
      if (outputFlag === "env") return header + encodeEnv(branch) + "\n";
      return format === "text" ? header + renderBranchesListTable([branch]) : undefined;
    },
  },
};

export const branchesCreateCommand = Command.make("create", config).pipe(
  withSearchHints({
    intents: [
      "spin up a preview branch for my feature work",
      "make a branch database with a copy of production data",
      "create a persistent branch in a chosen region and size",
    ],
    keywords: ["preview", "branching", "git branch", "with data"],
  }),
  Command.withDescription("Create a preview branch for the linked project."),
  Command.withShortDescription("Create a preview branch"),
  withPermissions(
    compose(
      {
        operations: [
          { operationId: "v1-create-a-branch", kind: "required" },
          {
            operationId: "v1-create-a-branch",
            kind: "required",
            when: [{ flag: "with-data" }],
            request: { body: { with_data: "true" } },
          },
        ],
        noApiEffectFlags: ["region", "size", "persistent", "notify-url", "git-branch"],
      },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...branchesCreateDeclaration,
    runtime: branchProvisioningRuntime("create"),
  }),
  withTargetPolicy({ group: "hosted", consent: "yes" }),
  withImpact("write"),
);
