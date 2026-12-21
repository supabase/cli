import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { postgresConfigRead, postgresConfigWrite } from "../postgres-config.shared.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { postgresConfigDelivery } from "../postgres-config.shared.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { stringSliceFlag } from "../../../command-internal/string-slice-flag.ts";
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
import { postgresConfigUpdate } from "./update.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

/**
 * CSV-splits each occurrence into config overrides, failing at parse time with a
 * diagnostic on malformed CSV — before the --experimental gate runs.
 */
export const postgresConfigUpdateConfigFlag = stringSliceFlag(
  "config",
  "Config overrides specified as a 'key=value' pair",
);

const config = {
  ...projectTargetFlags(),
  config: postgresConfigUpdateConfigFlag,
  replaceExistingOverrides: Flag.Boolean("replace-existing-overrides").pipe(
    Flag.withDescription(
      "Replace all existing overrides with the ones provided. Omit this flag to merge overrides instead.",
    ),
    Flag.withDefault(false),
  ),
  noRestart: Flag.Boolean("no-restart").pipe(
    Flag.withDescription("Do not restart the database after updating config."),
    Flag.withDefault(false),
  ),
} as const;

export type PostgresConfigUpdateFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["postgres-config", "update"]);
export const postgresConfigUpdateDelivery = {
  ...postgresConfigDelivery,
  config,
  handler: postgresConfigUpdate,
};
export const postgresConfigUpdateCommand = Command.make("update", config).pipe(
  withSearchHints({
    intents: [
      "change postgres parameters like max_connections or shared_buffers",
      "set statement_timeout or work_mem on hosted database",
    ],
    keywords: ["max_connections", "work_mem", "shared_buffers", "statement_timeout"],
  }),
  withSidebar({ title: "Update Postgres configurations" }),
  Command.withDescription("Update Postgres database config."),
  Command.withShortDescription("Update Postgres database config"),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["config", "no-restart"] },
      withCondition(postgresConfigRead, { flag: "replace-existing-overrides", is: false }),
      postgresConfigWrite,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...postgresConfigUpdateDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
