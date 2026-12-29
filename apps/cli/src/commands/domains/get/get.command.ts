import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { domainsRuntime, hostnameDelivery } from "../domains.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { domainsGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  // Kept parsed (and hidden) only so using it produces the removal error instead of an
  // unknown-flag parse error.
  includeRawOutput: Flag.Boolean("include-raw-output").pipe(
    Flag.withDescription("Removed: use -o json instead."),
    Flag.optional,
    Flag.withHidden,
  ),
} as const;

export type DomainsGetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const domainsGetDelivery = {
  ...hostnameDelivery,
  config,
  handler: domainsGet,
  resolveProject: (flags: DomainsGetFlags) => resolveProjectTarget(flags),
};

export const domainsGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "check the status of my custom domain",
      "see whether my domain DNS is verified",
      "show the custom hostname setup and records",
    ],
  }),
  withSidebar({ title: "Retrieve custom hostname config" }),
  Command.withDescription(
    "Retrieve the custom hostname config for your project, as stored in the Supabase platform.",
  ),
  Command.withShortDescription("Get the current custom hostname config"),
  Command.withExamples([
    {
      command: "supabase domains get --remote=abcdefghijklmnopqrst",
      description: "Get the custom hostname config for a project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-get-hostname-config", kind: "required" }],
        noApiEffectFlags: ["include-raw-output"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...domainsGetDelivery, runtime: domainsRuntime("get") }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
