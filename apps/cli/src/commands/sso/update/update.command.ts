import { Effect } from "effect";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { ssoRuntime, mutationOutput, providerResult, providerHooks } from "../sso.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { stringSliceFlag } from "../../../command-internal/string-slice-flag.ts";
import { SSO_NAME_ID_FORMATS } from "../sso.saml.ts";
import { ssoUpdate } from "./update.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

// All three domain flags are CSV string-slice flags; malformed CSV reports
// a diagnostic (see `stringSliceFlag`).
export const ssoUpdateDomainsFlag = stringSliceFlag(
  "domains",
  "Replace domains with this comma separated list of email domains.",
);

export const ssoUpdateAddDomainsFlag = stringSliceFlag(
  "add-domains",
  "Add this comma separated list of email domains to the identity provider.",
);

export const ssoUpdateRemoveDomainsFlag = stringSliceFlag(
  "remove-domains",
  "Remove this comma separated list of email domains from the identity provider.",
);

const config = {
  ...projectTargetFlags(),
  domains: ssoUpdateDomainsFlag,
  addDomains: ssoUpdateAddDomainsFlag,
  removeDomains: ssoUpdateRemoveDomainsFlag,
  metadataFile: Flag.String("metadata-file").pipe(
    Flag.withDescription(
      "File containing a SAML 2.0 Metadata XML document describing the identity provider.",
    ),
    Flag.optional,
  ),
  metadataUrl: Flag.String("metadata-url").pipe(
    Flag.withDescription(
      "URL pointing to a SAML 2.0 Metadata XML document describing the identity provider.",
    ),
    Flag.optional,
  ),
  skipUrlValidation: Flag.Boolean("skip-url-validation").pipe(
    Flag.withDescription(
      "Skip local validation of the SAML 2.0 Metadata URL (HTTPS requirement, live GET probe, and UTF-8 body decode). Use in air-gapped CI where the IDP is not reachable from the build agent.",
    ),
    Flag.withDefault(false),
  ),
  attributeMappingFile: Flag.String("attribute-mapping-file").pipe(
    Flag.withDescription(
      "File containing a JSON mapping between SAML attributes to custom JWT claims.",
    ),
    Flag.optional,
  ),
  nameIdFormat: Flag.Literals("name-id-format", SSO_NAME_ID_FORMATS).pipe(
    Flag.withDescription(
      "URI reference representing the classification of string-based identifier information.",
    ),
    Flag.optional,
  ),
  providerId: Argument.String("provider-id").pipe(
    Argument.withDescription("The ID of the SSO identity provider to update."),
  ),
};
export type SsoUpdateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const ssoUpdateDelivery = {
  config,
  output: mutationOutput,
  hooks: providerHooks,
  handler: (flags: SsoUpdateFlags) => ssoUpdate(flags).pipe(Effect.flatMap(providerResult)),
};
export const ssoUpdateCommand = Command.make("update", config).pipe(
  withSearchHints({
    intents: [
      "change SAML provider metadata or email domains",
      "refresh identity provider metadata from a file or URL",
      "edit attribute mapping for an SSO connection",
    ],
    keywords: ["saml", "idp"],
  }),
  withSidebar({ title: "Update an identity provider" }),
  // The `of a already added` grammar slip is part of the established output
  // string — don't fix it here.
  Command.withDescription(
    "Update the configuration settings of a already added SSO identity provider.",
  ),
  Command.withShortDescription("Update information about an SSO identity provider"),
  Command.withExamples([
    {
      command:
        "supabase sso update b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8 --add-domains example.com --remote=mwjylndxudmiehsxhmmz",
      description: "Update an SSO provider's domains",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          { operationId: "v1-get-a-sso-provider", kind: "required" },
          { operationId: "v1-update-a-sso-provider", kind: "required" },
        ],
        noApiEffectFlags: [
          "domains",
          "add-domains",
          "remove-domains",
          "metadata-file",
          "metadata-url",
          "skip-url-validation",
          "attribute-mapping-file",
          "name-id-format",
        ],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...ssoUpdateDelivery, runtime: ssoRuntime("update") }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
