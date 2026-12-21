import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { ssoInfo } from "./info.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
};
export type SsoInfoFlags = CliCommand.Command.Config.Infer<typeof config>;

export const ssoInfoCommand = Command.make("info", config).pipe(
  withSearchHints({
    intents: [
      "get the ACS URL and entity ID to give my identity provider",
      "values to paste into my identity provider when configuring SAML",
      "service provider details for SSO setup",
    ],
    keywords: ["acs url", "entity id", "sp metadata"],
  }),
  withSidebar({ title: "See your project's SSO information" }),
  Command.withDescription(
    "Returns all of the important SSO information necessary for your project to be registered with a SAML 2.0 compatible identity provider.",
  ),
  Command.withShortDescription("Returns the SAML SSO settings required for the identity provider"),
  Command.withExamples([
    {
      command: "supabase sso info --remote=mwjylndxudmiehsxhmmz",
      description: "Get SSO info for a project",
    },
  ]),
  withPermissions(
    compose({ operations: [] }, projectRefPicker, linkedProjectCache, branchResolution),
  ),
  Command.withHandler((flags) =>
    ssoInfo(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(managementApiRuntimeLayer(["sso", "info"])),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
