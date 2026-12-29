import { encodeSortedJson, encodeYaml } from "../../../command-internal/output.encoders.ts";
import { encodeBannedIpsToml } from "../network-bans.encoders.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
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
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
import { networkBansGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
};

export type NetworkBansGetFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["network-bans", "get"]);
export const networkBansGetDelivery = {
  config,
  handler: networkBansGet,
  output: Schema.Struct({
    banned_ipv4_addresses: Schema.Array(Schema.String),
    message: Schema.Literal(""),
  }),
  hooks: {
    onV3ResultEncode: (
      { output }: Effect.Success<ReturnType<typeof networkBansGet>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "yaml") return encodeYaml(output.banned_ipv4_addresses);
      if (outputFlag === "toml") return encodeBannedIpsToml(output.banned_ipv4_addresses);
      return outputFlag || format === "text"
        ? encodeSortedJson(output.banned_ipv4_addresses)
        : undefined;
    },
  },
};
export const networkBansGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "list blocked IP addresses for the project database",
      "check whether my IP got banned",
      "why can't I connect to my database after wrong password attempts",
    ],
    keywords: ["banned ips"],
  }),
  withSidebar({ title: "Retrieve network bans" }),
  Command.withDescription("Get the current network bans."),
  Command.withShortDescription("Get the current network bans"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-list-all-network-bans", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...networkBansGetDelivery,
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
