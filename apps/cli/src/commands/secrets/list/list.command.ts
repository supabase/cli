import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import type * as CliCommand from "effect/cli/Command";
import { Command } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { V1ListAllSecretsOutput } from "@supabase/api/effect";
import { Schema, type Effect } from "effect";
import { encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
  shapePtr,
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTomlListWrapper,
} from "../../../command-internal/struct-output.encoders.ts";
import { renderSecretsListTable } from "../secrets.format.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { secretsList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type SecretsListFlags = CliCommand.Command.Config.Infer<typeof config>;

const secretShape = shapeStruct([
  ["name", shapeString],
  ["updated_at", shapePtr(shapeString)],
  ["value", shapeString],
]);
const secretsShape = shapeSlice(secretShape);
const secretsTomlShape = shapeTomlListWrapper("secrets", secretShape);

export const secretsListDelivery = {
  config,
  handler: secretsList,
  resolveProject: (flags: SecretsListFlags) => resolveProjectTarget(flags),
  output: Schema.Struct({ secrets: V1ListAllSecretsOutput, message: Schema.Literal("") }),
  hooks: {
    onV3ResultEncode: (
      { output: { secrets } }: Effect.Success<ReturnType<typeof secretsList>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeSortedJson(secrets);
      if (outputFlag === "yaml") return encodeStructYaml(secrets, secretsShape);
      if (outputFlag === "toml") return encodeStructToml({ secrets }, secretsTomlShape);
      return format === "text" ? renderSecretsListTable(secrets) : undefined;
    },
  },
};

export const secretsListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "show which secrets exist in the project",
      "see the names of my function environment variables",
      "check if a secret is already set",
    ],
    keywords: ["env list"],
  }),
  withSidebar({ title: "List all secrets" }),
  Command.withDescription("List all secrets in the linked project."),
  Command.withShortDescription("List all secrets on Supabase"),
  Command.withExamples([
    {
      command: "supabase secrets list",
      description: "List all secrets for the linked project",
    },
    {
      command: "supabase secrets list --remote=abcdefghijklmnopqrst",
      description: "List secrets for a specific project",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-secrets", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...secretsListDelivery,
    runtime: managementApiRuntime(["secrets", "list"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
