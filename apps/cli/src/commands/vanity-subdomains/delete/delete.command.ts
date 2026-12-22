import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { deleteDelivery, vanityRuntime } from "../vanity-subdomains.delivery.ts";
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
import { vanitySubdomainsDelete } from "./delete.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type VanitySubdomainsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

export const vanitySubdomainsDeleteDelivery = {
  ...deleteDelivery,
  config,
  handler: vanitySubdomainsDelete,
};
export const vanitySubdomainsDeleteCommand = Command.make("delete", config).pipe(
  withSearchHints({
    intents: ["give up my vanity subdomain", "go back to the random project ref URL"],
    keywords: ["release subdomain"],
  }),
  withSidebar({ title: "Delete vanity subdomain" }),
  Command.withDescription(
    "Deletes the vanity subdomain for a project, and reverts to using the project ref for routing.",
  ),
  Command.withShortDescription("Delete the vanity subdomain"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-deactivate-vanity-subdomain-config", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...vanitySubdomainsDeleteDelivery, runtime: vanityRuntime("delete") }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
