import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { postgresConfigRead, postgresConfigWrite } from "../postgres-config.shared.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { stringSliceFlag } from "../../../command-internal/string-slice-flag.ts";
import {
  validateOutputFormat,
  withCommandTelemetry,
} from "../../../telemetry/command-telemetry.ts";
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
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // Validate the -o value before the --experimental gate, so an invalid value is
      // reported even without --experimental set.
      yield* validateOutputFormat(RESOURCE_OUTPUT_FORMATS);
      // managementApiRuntimeLayer eagerly resolves an access token, so it's provided here
      // (after the gate) rather than via Command.provide, which would build it — and fail
      // on a missing token — before this generator's first yield* runs.
      yield* requiredExperimentalAccess.check;
      return yield* postgresConfigDelete(flags).pipe(
        withCommandTelemetry({ flags }),
        Effect.provide(managementApiRuntimeLayer(["postgres-config", "delete"])),
      );
    }).pipe(withJsonErrorHandling),
  ),
  requiredExperimentalAccess.annotate,
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
