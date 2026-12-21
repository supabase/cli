import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Effect } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { postgresConfigRead } from "../postgres-config.shared.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import {
  validateOutputFormat,
  withCommandTelemetry,
} from "../../../telemetry/command-telemetry.ts";
import { postgresConfigGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type PostgresConfigGetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const postgresConfigGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "see current custom postgres settings",
      "show postgres parameter overrides on my project",
    ],
    keywords: ["show settings", "gucs"],
  }),
  withSidebar({ title: "Retrieve the current Postgres config overrides" }),
  Command.withDescription("Get the current Postgres database config overrides."),
  Command.withShortDescription("Get Postgres database config"),
  withPermissions(
    compose(
      { operations: [] },
      postgresConfigRead,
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
      return yield* postgresConfigGet(flags).pipe(
        withCommandTelemetry({ flags }),
        Effect.provide(managementApiRuntimeLayer(["postgres-config", "get"])),
      );
    }).pipe(withJsonErrorHandling),
  ),
  requiredExperimentalAccess.annotate,
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
