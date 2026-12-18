import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import {
  validateOutputFormat,
  withCommandTelemetry,
} from "../../../telemetry/command-telemetry.ts";
import { sslEnforcementUpdate } from "./update.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  enableDbSslEnforcement: Flag.Boolean("enable-db-ssl-enforcement").pipe(
    Flag.withDescription(
      "Whether the DB should enable SSL enforcement for all external connections.",
    ),
    Flag.withDefault(false),
  ),
  disableDbSslEnforcement: Flag.Boolean("disable-db-ssl-enforcement").pipe(
    Flag.withDescription(
      "Whether the DB should disable SSL enforcement for all external connections.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type SslEnforcementUpdateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const sslEnforcementUpdateCommand = Command.make("update", config).pipe(
  withSearchHints({
    intents: [
      "turn SSL required on or off for database connections",
      "force clients to use TLS",
      "allow unencrypted database connections",
    ],
    keywords: ["tls"],
  }),
  withSidebar({ title: "Update SSL enforcement configurations" }),
  Command.withDescription("Update SSL enforcement configuration."),
  Command.withShortDescription("Update SSL enforcement configuration"),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-update-ssl-enforcement-config",
            kind: "required",
            when: [{ flag: "enable-db-ssl-enforcement", is: true }],
          },
          {
            operationId: "v1-update-ssl-enforcement-config",
            kind: "required",
            when: [{ flag: "disable-db-ssl-enforcement", is: true }],
          },
        ],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // An invalid `-o` value must be rejected before the missing
      // `--experimental` check, matching flag-parsing precedence.
      yield* validateOutputFormat(RESOURCE_OUTPUT_FORMATS);
      // The --experimental gate must run before `managementApiRuntimeLayer` is
      // provided (inline here, not via `Command.provide`) — that layer eagerly
      // resolves an access token and would fail on a missing one first.
      yield* requiredExperimentalAccess.check;
      return yield* sslEnforcementUpdate(flags).pipe(
        withCommandTelemetry({ flags }),
        Effect.provide(managementApiRuntimeLayer(["ssl-enforcement", "update"])),
      );
    }).pipe(withJsonErrorHandling),
  ),
  requiredExperimentalAccess.annotate,
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
