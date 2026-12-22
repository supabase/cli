import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { domainsRuntime, hostnameDelivery } from "../domains.delivery.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { domainsCreate } from "./create.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  customHostname: Flag.String("custom-hostname").pipe(
    Flag.withDescription("The custom hostname to use for your Supabase project."),
  ),
  // Kept parsed (and hidden) only so using it produces the removal error instead of an
  // unknown-flag parse error.
  includeRawOutput: Flag.Boolean("include-raw-output").pipe(
    Flag.withDescription("Removed: use -o json instead."),
    Flag.optional,
    Flag.withHidden,
  ),
} as const;

export type DomainsCreateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const domainsCreateDelivery = {
  ...hostnameDelivery,
  config,
  handler: domainsCreate,
  resolveProject: (flags: DomainsCreateFlags) => resolveProjectTarget(flags),
};

export const domainsCreateCommand = Command.make("create", config).pipe(
  withSearchHints({
    intents: [
      "register my own domain name for the project",
      "start setting up a custom hostname",
      "get the DNS records I need to add for my domain",
    ],
    keywords: ["cname"],
  }),
  Command.withDescription(
    "Create a custom hostname for your Supabase project. Expects your custom hostname to have a CNAME record to your Supabase project's subdomain.",
  ),
  Command.withShortDescription("Create a custom hostname"),
  Command.withExamples([
    {
      command:
        "supabase domains create --custom-hostname example.com --remote=abcdefghijklmnopqrst",
      description: "Create a custom hostname for a project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-update-hostname-config", kind: "required" }],
        noApiEffectFlags: ["custom-hostname", "include-raw-output"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...domainsCreateDelivery, runtime: domainsRuntime("create") }),
  withTargetPolicy({ group: "hosted", consent: "yes" }),
  withImpact("write"),
);
