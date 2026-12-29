import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";

import { Layer, Schema } from "effect";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../command-internal/command-executor.ts";
import { logoutRuntimeLayer } from "./logout.layers.ts";
import { logout } from "./logout.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

export const logoutExecution = {
  config: {},
  handler: logout,
  output: Schema.Struct({ message: Schema.String }),
  hooks: {
    onResultReady: (
      result: { output: { message: string }; alreadyLoggedOut: boolean },
      { ux }: ResultReadyContext,
    ) =>
      result.alreadyLoggedOut
        ? ux.writeStderrLine(result.output.message, { suppressInMachineMode: true })
        : ux.writeStdoutLine(result.output.message),
  },
};

export const logoutCommand = Command.make("logout").pipe(
  withSearchHints({
    intents: [
      "sign out on this machine",
      "remove saved credentials from this machine",
      "switch to a different account",
    ],
    keywords: ["sign out", "credentials", "token"],
  }),
  withSidebar({ category: "general" }),
  Command.withDescription("Log out and delete access tokens locally."),
  Command.withShortDescription("Log out and delete access tokens locally"),
  withPermissions({ operations: [] }),
  withManagedHandler({
    ...logoutExecution,
    runtime: { required: Layer.empty, completion: logoutRuntimeLayer },
  }),
  withTargetPolicy({ group: "account", consent: "none" }),
  withImpact("write"),
);
