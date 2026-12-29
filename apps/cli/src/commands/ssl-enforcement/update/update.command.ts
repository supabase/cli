import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { sslDelivery } from "../ssl-enforcement.delivery.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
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

const runtime = managementApiRuntime(["ssl-enforcement", "update"]);
export const sslEnforcementUpdateDelivery = {
  ...sslDelivery,
  config,
  handler: sslEnforcementUpdate,
};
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
  withManagedHandler({
    ...sslEnforcementUpdateDelivery,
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
