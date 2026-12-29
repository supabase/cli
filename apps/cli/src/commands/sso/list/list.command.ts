import { Effect } from "effect";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { ssoRuntime, listOutput, listResult, providerHooks } from "../sso.delivery.ts";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { ssoList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
};
export type SsoListFlags = CliCommand.Command.Config.Infer<typeof config>;

export const ssoListDelivery = {
  config,
  output: listOutput,
  hooks: providerHooks,
  handler: (flags: SsoListFlags) => ssoList(flags).pipe(Effect.flatMap(listResult)),
};
export const ssoListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see all configured SAML identity providers",
      "which SSO connections does my project have",
    ],
    keywords: ["idp"],
  }),
  withSidebar({ title: "List all identity providers" }),
  Command.withDescription("List all SSO identity providers for a project."),
  Command.withShortDescription("List all SSO identity providers"),
  Command.withExamples([
    {
      command: "supabase sso list --remote=mwjylndxudmiehsxhmmz",
      description: "List all SSO providers for a project",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-sso-provider", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({ ...ssoListDelivery, runtime: ssoRuntime("list") }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
