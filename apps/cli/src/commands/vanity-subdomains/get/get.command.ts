import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { getDelivery, vanityRuntime } from "../vanity-subdomains.delivery.ts";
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
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
import { vanitySubdomainsGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
};

export type VanitySubdomainsGetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const vanitySubdomainsGetDelivery = { ...getDelivery, config, handler: vanitySubdomainsGet };
export const vanitySubdomainsGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "see which vanity subdomain my project uses",
      "check if a friendly project URL is set",
    ],
  }),
  withSidebar({ title: "Retrieve vanity subdomain" }),
  Command.withDescription("Get the current vanity subdomain."),
  Command.withShortDescription("Get the current vanity subdomain"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-get-vanity-subdomain-config", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...vanitySubdomainsGetDelivery, runtime: vanityRuntime("get") }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
