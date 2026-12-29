import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { sslDelivery } from "../ssl-enforcement.delivery.ts";
import { Command } from "effect/cli";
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
import { sslEnforcementGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type SslEnforcementGetFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["ssl-enforcement", "get"]);
export const sslEnforcementGetDelivery = { ...sslDelivery, config, handler: sslEnforcementGet };
export const sslEnforcementGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "check whether SSL is required for database connections",
      "is TLS enforced on my database",
    ],
    keywords: ["tls"],
  }),
  withSidebar({ title: "Retrieve the current SSL enforcement configuration" }),
  Command.withDescription("Get the current SSL enforcement configuration."),
  Command.withShortDescription("Get SSL enforcement configuration"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-get-ssl-enforcement-config", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...sslEnforcementGetDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
