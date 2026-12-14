import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { FlagDocumentation } from "../../command-internal/flag-documentation.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { Effect, Layer, Schema } from "effect";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../command-internal/command-executor.ts";
import {
  LOGIN_SUCCESS_MESSAGE,
  LOGGED_IN_MSG,
  tokenCreatedMessage,
} from "../../command-internal/ensure-login.ts";
import { loginRuntimeLayer } from "./login.layers.ts";
import { login } from "./login.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../command-internal/command-permissions/model.ts";
import { loginProfile } from "../../command-internal/login-api.layer.ts";

const config = {
  token: Flag.String("token").pipe(
    Flag.withDescription("Use provided token instead of automatic login flow."),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("Name that will be used to store token in your settings."),
    Flag.annotate(FlagDocumentation, {
      defaultValue: "built-in token name generator",
      helpDefault: "generated when omitted",
    }),
    Flag.optional,
  ),
  noBrowser: Flag.Boolean("no-browser").pipe(
    Flag.withDescription("Do not open browser automatically."),
    Flag.withDefault(false),
  ),
} as const;

export type LoginFlags = CliCommand.Command.Config.Infer<typeof config>;

export const loginExecution = {
  config,
  output: Schema.Struct({
    token_name: Schema.optionalKey(Schema.String),
    message: Schema.Literal(LOGIN_SUCCESS_MESSAGE),
  }),
  handler: login,
  hooks: {
    onResultReady: (
      { output, hookData }: Effect.Success<ReturnType<typeof login>>,
      { ux }: ResultReadyContext,
    ) =>
      Effect.gen(function* () {
        const { token_name: tokenName } = output;
        if (tokenName !== undefined) {
          yield* ux.writeStdoutLine(() => `${tokenCreatedMessage(tokenName)}\n`);
        }
        yield* ux.writeStdoutLine(LOGGED_IN_MSG);
        if (hookData.claudeHint.length > 0) {
          yield* ux.writeStderrLine(hookData.claudeHint, { suppressInMachineMode: true });
        }
      }),
  },
};

export const loginCommand = Command.make("login", config).pipe(
  withSidebar({ category: "general", title: "Log in to a Supabase account" }),
  Command.withDescription("Authenticate using an access token."),
  Command.withShortDescription("Authenticate using an access token"),
  withPermissions(
    compose({ operations: [], noApiEffectFlags: ["token", "name", "no-browser"] }, loginProfile),
  ),
  withManagedHandler({
    ...loginExecution,
    runtime: { required: Layer.empty, completion: loginRuntimeLayer },
  }),
  withTargetPolicy({
    group: "account",
    consent: "none",
    consentExemptReason: "mints the caller's own access token",
  }),
);
