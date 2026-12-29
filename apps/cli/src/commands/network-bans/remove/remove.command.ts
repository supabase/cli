import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { Effect, Layer, Schema } from "effect";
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
import { stringSliceFlag } from "../../../command-internal/string-slice-flag.ts";
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
import { networkBansRemove } from "./remove.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

/**
 * CSV-splits each occurrence (`--db-unban-ip=1.2.3.4,5.6.7.8` → two IPs) and appends across
 * repeats, failing at parse time with a diagnostic on malformed CSV. If `-o` is also
 * invalid, this error wins since `-o` is validated later, in the handler.
 */
export const networkBansRemoveDbUnbanIpFlag = stringSliceFlag(
  "db-unban-ip",
  "IP to allow DB connections from.",
);

const config = {
  ...projectTargetFlags(),
  dbUnbanIp: networkBansRemoveDbUnbanIpFlag,
} as const;

export type NetworkBansRemoveFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["network-bans", "remove"]);
export const networkBansRemoveDelivery = {
  config,
  handler: networkBansRemove,
  output: Schema.Struct({ message: Schema.Literal("Successfully removed network bans.") }),
  hooks: {
    onV3ResultEncode: (
      { output }: Effect.Success<ReturnType<typeof networkBansRemove>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      return outputFlag || format === "text" ? `${output.message}\n` : undefined;
    },
  },
};
export const networkBansRemoveCommand = Command.make("remove", config).pipe(
  withSearchHints({
    intents: [
      "unblock an IP address that was banned",
      "let my IP connect to the database again",
      "lift a ban after too many failed login attempts",
    ],
    keywords: ["unban"],
  }),
  Command.withDescription("Remove a network ban."),
  Command.withShortDescription("Remove a network ban"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-delete-network-bans", kind: "required" }],
        noApiEffectFlags: ["db-unban-ip"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...networkBansRemoveDelivery,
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
