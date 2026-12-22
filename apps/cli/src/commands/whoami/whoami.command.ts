import { withSidebar } from "../../command-internal/command-sidebar.ts";
import type * as CliCommand from "effect/cli/Command";
import { Command } from "effect/cli";

import { withOutputFlagPolicy } from "../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { Schema } from "effect";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../command-internal/command-executor.ts";
import { WhoamiOutputFlagUnsupportedError } from "./whoami.errors.ts";
import { renderWhoamiTable } from "./whoami.format.ts";
import { whoami } from "./whoami.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

const config = {};
export type WhoamiFlags = CliCommand.Command.Config.Infer<typeof config>;

export const whoamiExecution = {
  config,
  handler: whoami,
  output: Schema.Struct({
    id: Schema.String,
    email: Schema.NullOr(Schema.String),
    username: Schema.String,
  }),
  hooks: {
    onResultReady: (
      { profile }: { profile: Parameters<typeof renderWhoamiTable>[0] },
      { ux }: ResultReadyContext,
    ) => ux.writeStdoutLine(() => renderWhoamiTable(profile).replace(/\n$/, "")),
  },
};

export const whoamiCommand = Command.make("whoami", config).pipe(
  withSearchHints({
    intents: [
      "check which account I am logged in as",
      "verify the CLI is authenticated",
      "see current user email",
    ],
    keywords: ["current user", "logged in", "identity"],
  }),
  withSidebar({ category: "general" }),
  Command.withDescription("Show information about the currently logged-in user."),
  Command.withShortDescription("Show the current user"),
  Command.withExamples([
    {
      command: "supabase whoami",
      description: "Show the current user",
    },
    {
      command: "supabase whoami --output-format json",
      description: "Show the current user as JSON",
    },
  ]),
  withPermissions({ operations: [{ operationId: "v1-get-profile", kind: "required" }] }),
  withManagedHandler({ ...whoamiExecution, runtime: managementApiRuntime(["whoami"]) }),
  withOutputFlagPolicy({
    unsupported: () =>
      new WhoamiOutputFlagUnsupportedError({
        message: unsupportedOutputFlagMessage("whoami"),
      }),
  }),
  withTargetPolicy({ group: "account", consent: "none" }),
  withImpact("read"),
);
