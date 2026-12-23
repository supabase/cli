import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import type * as CliCommand from "effect/cli/Command";
import { Command } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { V1ListAllBackupsOutput } from "@supabase/api/effect";
import { Schema, type Effect } from "effect";
import { encodeEnv, encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
} from "../../../command-internal/struct-output.encoders.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { backupsList } from "./list.handler.ts";
import { BACKUPS_RESPONSE_SHAPE, renderPitrTable, renderLogicalTable } from "./list.format.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type BackupsListFlags = CliCommand.Command.Config.Infer<typeof config>;

export const backupsListDelivery = {
  config,
  handler: backupsList,
  resolveProject: (flags: BackupsListFlags) => resolveProjectTarget(flags),
  output: V1ListAllBackupsOutput.mapFields((fields) => ({
    ...fields,
    message: Schema.Literal(""),
  })),
  hooks: {
    onV3ResultEncode: (
      {
        output: { message: _message, ...response },
      }: Effect.Success<ReturnType<typeof backupsList>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json")
        return encodeSortedJson(response, { nullForEmptyArrays: ["backups"] });
      if (outputFlag === "yaml") return encodeStructYaml(response, BACKUPS_RESPONSE_SHAPE);
      if (outputFlag === "toml")
        return encodeStructToml(
          { ...response, backups: response.backups.length ? response.backups : undefined },
          BACKUPS_RESPONSE_SHAPE,
        );
      if (outputFlag === "env") return encodeEnv(response) + "\n";
      if (format === "text")
        return response.backups.length ? renderLogicalTable(response) : renderPitrTable(response);
    },
  },
};

export const backupsListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see available database backups",
      "check which restore points exist",
      "find the earliest and latest point to recover to",
    ],
    keywords: ["restore points"],
  }),
  withSidebar({ title: "List available physical backups" }),
  Command.withDescription("Lists available physical backups"),
  Command.withShortDescription("Lists available physical backups"),
  Command.withExamples([
    {
      command: "supabase backups list",
      description: "List all physical backups",
    },
    {
      command: "supabase backups list --remote=<ref>",
      description: "List backups for a specific project",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-backups", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...backupsListDelivery,
    runtime: managementApiRuntime(["backups", "list"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
