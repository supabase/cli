import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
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
import { postgresConfigDelete } from "./delete.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

/**
 * CSV-splits each occurrence into config keys, failing at parse time with a diagnostic
 * on malformed CSV — before the --experimental gate runs.
 */
export const postgresConfigDeleteConfigFlag = stringSliceFlag(
  "config",
  "Config keys to delete (comma-separated)",
);

const config = {
  ...projectTargetFlags(),
  config: postgresConfigDeleteConfigFlag,
  noRestart: Flag.Boolean("no-restart").pipe(
    Flag.withDescription("Do not restart the database after deleting config."),
    Flag.withDefault(false),
  ),
} as const;

export type PostgresConfigDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["postgres-config", "delete"]);
export const postgresConfigDeleteDelivery = {
  ...postgresConfigDelivery,
  config,
  handler: postgresConfigDelete,
};
export const postgresConfigDeleteCommand = Command.make("delete", config).pipe(
  withSearchHints({
    intents: ["reset postgres parameters to defaults", "remove custom postgres settings"],
    keywords: ["revert", "reset to default"],
  }),
  Command.withDescription("Delete specific Postgres database config overrides."),
  Command.withShortDescription("Delete Postgres database config overrides"),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["config", "no-restart"] },
      postgresConfigRead,
      postgresConfigWrite,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...postgresConfigDeleteDelivery,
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
