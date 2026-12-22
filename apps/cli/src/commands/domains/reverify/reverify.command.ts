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
import { domainsReverify } from "./reverify.handler.ts";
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

export type DomainsReverifyFlags = CliCommand.Command.Config.Infer<typeof config>;

export const domainsReverifyDelivery = {
  ...hostnameDelivery,
  config,
  handler: domainsReverify,
  resolveProject: (flags: DomainsReverifyFlags) => resolveProjectTarget(flags),
};

export const domainsReverifyCommand = Command.make("reverify", config).pipe(
  withSearchHints({
    intents: [
      "retry DNS verification for my custom domain",
      "recheck my CNAME or TXT records after changing DNS",
      "domain stuck pending verification",
    ],
    keywords: ["recheck"],
  }),
  withSidebar({ title: "Re-verify custom hostname config" }),
  Command.withDescription("Re-verify the custom hostname config for your project."),
  Command.withShortDescription("Re-verify the custom hostname config"),
  Command.withExamples([
    {
      command: "supabase domains reverify --remote=abcdefghijklmnopqrst",
      description: "Re-verify the custom hostname for a project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-verify-dns-config", kind: "required" }],
        noApiEffectFlags: ["include-raw-output"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...domainsReverifyDelivery, runtime: domainsRuntime("reverify") }),
  withTargetPolicy({
    group: "hosted",
    consent: "none",
    consentExemptReason: "re-runs verification and changes no configuration",
  }),
  withImpact("write"),
);
