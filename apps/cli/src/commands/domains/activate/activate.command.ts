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
import { domainsActivate } from "./activate.handler.ts";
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

export type DomainsActivateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const domainsActivateDelivery = {
  ...hostnameDelivery,
  config,
  handler: domainsActivate,
  resolveProject: (flags: DomainsActivateFlags) => resolveProjectTarget(flags),
};

export const domainsActivateCommand = Command.make("activate", config).pipe(
  withSearchHints({
    intents: [
      "switch the project over to my custom domain",
      "go live with my own domain",
      "make the API answer on my domain name",
    ],
    keywords: ["go live"],
  }),
  withSidebar({ title: "Activate custom hostname" }),
  Command.withDescription(
    "Activates the custom hostname configuration for a project. This reconfigures your Supabase project to respond to requests on your custom hostname. After the custom hostname is activated, your project's auth services will no longer function on the Supabase-provisioned subdomain.",
  ),
  Command.withShortDescription("Activate the custom hostname for a project"),
  Command.withExamples([
    {
      command: "supabase domains activate --remote=abcdefghijklmnopqrst",
      description: "Activate the custom hostname for a project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-activate-custom-hostname", kind: "required" }],
        noApiEffectFlags: ["include-raw-output"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...domainsActivateDelivery, runtime: domainsRuntime("activate") }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
