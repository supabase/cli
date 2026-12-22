import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { domainsRuntime, deleteDelivery } from "../domains.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { domainsDelete } from "./delete.handler.ts";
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

export type DomainsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

export const domainsDeleteDelivery = {
  ...deleteDelivery,
  config,
  handler: domainsDelete,
  resolveProject: (flags: DomainsDeleteFlags) => resolveProjectTarget(flags),
};

export const domainsDeleteCommand = Command.make("delete", config).pipe(
  withSearchHints({
    intents: [
      "remove my custom domain from the project",
      "stop using my own domain and go back to the supabase.co URL",
      "remove the custom hostname config",
    ],
    keywords: ["remove domain"],
  }),
  withSidebar({ title: "Delete custom hostname config" }),
  Command.withDescription("Deletes the custom hostname config for your project."),
  Command.withShortDescription("Delete the custom hostname config"),
  Command.withExamples([
    {
      command: "supabase domains delete --remote=abcdefghijklmnopqrst",
      description: "Delete the custom hostname config for a project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-Delete hostname config", kind: "required" }],
        noApiEffectFlags: ["include-raw-output"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...domainsDeleteDelivery, runtime: domainsRuntime("delete") }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
