import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { activateDelivery, vanityRuntime } from "../vanity-subdomains.delivery.ts";
import { Command, Flag } from "effect/cli";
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
import { vanitySubdomainsActivate } from "./activate.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  // Optional at parse time so the --experimental gate, login check, and project-ref
  // resolution all run first; required-ness is enforced in the handler after ref
  // resolution.
  desiredSubdomain: Flag.String("desired-subdomain").pipe(
    Flag.withDescription("The desired vanity subdomain to use for your Supabase project."),
    Flag.annotate(FlagDocumentation, { required: true }),
    Flag.optional,
  ),
} as const;

export type VanitySubdomainsActivateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const vanitySubdomainsActivateDelivery = {
  ...activateDelivery,
  config,
  handler: vanitySubdomainsActivate,
};
export const vanitySubdomainsActivateCommand = Command.make("activate", config).pipe(
  withSearchHints({
    intents: [
      "claim a vanity subdomain for my project",
      "switch the project URL to a friendly name under supabase.co",
      "use my chosen subdomain name",
    ],
    keywords: ["claim"],
  }),
  Command.withDescription(
    "Activate a vanity subdomain for your Supabase project. This reconfigures your Supabase project to respond to requests on your vanity subdomain. After the vanity subdomain is activated, your project's auth services will no longer function on the {project-ref}.{supabase-domain} hostname.",
  ),
  Command.withShortDescription("Activate a vanity subdomain"),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-activate-vanity-subdomain-config",
            kind: "required",
            when: [{ flag: "desired-subdomain", present: true }],
          },
          {
            operationId: "v1-activate-vanity-subdomain-config",
            kind: "required",
            when: [{ flag: "desired-subdomain", oneOf: [""] }],
          },
        ],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...vanitySubdomainsActivateDelivery, runtime: vanityRuntime("activate") }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
