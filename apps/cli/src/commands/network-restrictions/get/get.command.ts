import { V1GetNetworkRestrictionsOutput } from "@supabase/api/effect";
import { encodeRestrictions } from "../network-restrictions.format.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer, Schema } from "effect";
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
import { networkRestrictionsGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type NetworkRestrictionsGetFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["network-restrictions", "get"]);
export const networkRestrictionsGetDelivery = {
  config,
  handler: networkRestrictionsGet,
  output: Schema.Struct({ ...V1GetNetworkRestrictionsOutput.fields, message: Schema.Literal("") }),
  hooks: { onV3ResultEncode: encodeRestrictions },
};

export const networkRestrictionsGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "see which IP ranges are allowed to connect to my database",
      "show the current IP allow list",
      "check if network restrictions are enabled",
    ],
    keywords: ["allowlist"],
  }),
  withSidebar({ title: "Retrieve network restrictions" }),
  Command.withDescription("Get the current network restrictions."),
  Command.withShortDescription("Get the current network restrictions"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-get-network-restrictions", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...networkRestrictionsGetDelivery,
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
