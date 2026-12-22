import { Effect } from "effect";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { ssoRuntime, providerOutput, providerResult, providerHooks } from "../sso.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { ssoRemove } from "./remove.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  providerId: Argument.String("provider-id").pipe(
    Argument.withDescription("The ID of the SSO identity provider to remove."),
  ),
};
export type SsoRemoveFlags = CliCommand.Command.Config.Infer<typeof config>;

export const ssoRemoveDelivery = {
  config,
  output: providerOutput,
  hooks: providerHooks,
  handler: (flags: SsoRemoveFlags) => ssoRemove(flags).pipe(Effect.flatMap(providerResult)),
};
export const ssoRemoveCommand = Command.make("remove", config).pipe(
  withSearchHints({
    intents: [
      "disconnect an identity provider",
      "delete a SAML SSO connection",
      "stop company sign-in through an IdP",
    ],
    keywords: ["idp"],
  }),
  withSidebar({ title: "Remove an identity provider" }),
  Command.withDescription(
    "Remove a connection to an already added SSO identity provider. Removing the provider will prevent existing users from logging in. Please treat this command with care.",
  ),
  Command.withShortDescription("Remove an existing SSO identity provider"),
  Command.withExamples([
    {
      command:
        "supabase sso remove b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8 --remote=mwjylndxudmiehsxhmmz",
      description: "Remove an SSO provider by ID",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-delete-a-sso-provider", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...ssoRemoveDelivery, runtime: ssoRuntime("remove") }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
