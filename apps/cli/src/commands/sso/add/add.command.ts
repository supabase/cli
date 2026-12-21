import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { stringSliceFlag } from "../../../command-internal/string-slice-flag.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { SSO_NAME_ID_FORMATS } from "../sso.saml.ts";
import { ssoAdd } from "./add.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

// `--domains` is a CSV string-slice flag; malformed CSV reports a diagnostic (see `stringSliceFlag`).
export const ssoAddDomainsFlag = stringSliceFlag(
  "domains",
  "Comma separated list of email domains to associate with the added identity provider.",
);

const config = {
  ...projectTargetFlags(),
  // No `Flag.optional`: `--type` is required, enforced by the CLI parser.
  type: Flag.Literals("type", ["saml"] as const).pipe(
    Flag.withAlias("t"),
    Flag.withDescription("Type of identity provider (according to supported protocol)."),
  ),
  domains: ssoAddDomainsFlag,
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
    withFlagSearchHints({ intents: ["allow a metadata URL that fails validation"] }),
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
  dedicatedScope: Flag.Boolean("dedicated-scope").pipe(
    withFlagSearchHints({ intents: ["use separate SAML entity ID per provider"] }),
    Flag.withDescription(
      "Scope the SAML entity ID, metadata URL and ACS URL to this identity provider instead of the shared project-wide URLs.",
    ),
    Flag.withDefault(false),
  ),
  nameIdFormat: Flag.Literals("name-id-format", SSO_NAME_ID_FORMATS).pipe(
    Flag.withDescription(
      "URI reference representing the classification of string-based identifier information.",
    ),
    Flag.optional,
  ),
};
export type SsoAddFlags = CliCommand.Command.Config.Infer<typeof config>;

export const ssoAddCommand = Command.make("add", config).pipe(
  withSearchHints({
    intents: [
      "connect a new SAML identity provider",
      "register an enterprise SSO connection with metadata XML",
      "set up SAML login for a company email domain",
    ],
    keywords: ["saml", "idp"],
  }),
  withSidebar({ title: "Add an identity provider" }),
  Command.withDescription(
    "Add and configure a new connection to a SSO identity provider to your Supabase project.",
  ),
  Command.withShortDescription("Add a new SSO identity provider"),
  Command.withExamples([
    {
      command:
        "supabase sso add --type saml --metadata-url 'https://...' --domains example.com --remote=mwjylndxudmiehsxhmmz",
      description: "Add a new SAML SSO provider",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-create-a-sso-provider", kind: "required" }],
        noApiEffectFlags: [
          "type",
          "domains",
          "metadata-file",
          "metadata-url",
          "skip-url-validation",
          "attribute-mapping-file",
          "name-id-format",
          "dedicated-scope",
        ],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    ssoAdd(flags).pipe(
      withCommandTelemetry({
        flags,
        config,
      }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(managementApiRuntimeLayer(["sso", "add"])),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
