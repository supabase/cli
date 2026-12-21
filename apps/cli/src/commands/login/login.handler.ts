import { Effect, FileSystem, Option, Path, Redacted } from "effect";

import { CommandCredentials } from "../../auth/command-credentials.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { saveProfileName } from "../../config/profile-file.ts";
import {
  LOGIN_SUCCESS_MESSAGE,
  browserLogin,
  postLoginTelemetry,
} from "../../command-internal/ensure-login.ts";
import { agentDetected } from "../../command-internal/agent-mode.ts";
import {
  RELAY_LINK_MESSAGE,
  finishRelayLogin,
  startRelayLogin,
} from "../../command-internal/relay-login.ts";
import { currentShellPlatform, shellQuoteArgument } from "../../command-internal/shell-quote.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import { lastExplicitLongFlagValue } from "../../shared/cli/flag-groups.ts";
import { ProfileFlag } from "../../command-internal/global-flags.ts";
import { DEFAULT_PROFILE, isBuiltinProfileName } from "../../command-internal/profile.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { Stdin } from "../../shared/runtime/stdin.service.ts";
import { Tty } from "../../shared/runtime/tty.service.ts";
import { readRelayLoginArm } from "../../shared/telemetry/relay-login-arm.service.ts";
import { suggestClaudePlugin } from "./login-claude-hint.ts";
import {
  LOGIN_MISSING_TOKEN_MACHINE_OUTPUT_MESSAGE,
  LOGIN_MISSING_TOKEN_MESSAGE,
  LoginMissingTokenError,
  LoginRelaySessionError,
  LoginSaveTokenError,
} from "./login.errors.ts";
import type { LoginFlags } from "./login.command.ts";

export const login = Effect.fn("login")(function* (flags: LoginFlags) {
  const output = yield* Output;
  const credentials = yield* CommandCredentials;
  const tty = yield* Tty;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileFlag = yield* ProfileFlag;
  const commandSettings = yield* CommandSettings;
  const runtimeInfo = yield* RuntimeInfo;

  const claudeHint = suggestClaudePlugin({ stdoutIsTty: tty.stdoutIsTty });

  // Persists the chosen profile to `<SUPABASE_HOME or ~/.supabase>/profile` on success: a
  // built-in name as given, or a profile file path made absolute so later commands find it from
  // any folder. A write failure is fatal, and in text output a profile other than `supabase` is
  // confirmed. An explicit flag counts even at its default value and the last occurrence wins, so
  // `login --profile supabase` persists "supabase", shadowing SUPABASE_PROFILE without
  // re-persisting it.
  const cliArgs = yield* Effect.serviceOption(CliArgs);
  const explicitProfileFlag = Option.match(cliArgs, {
    onNone: () => undefined,
    onSome: ({ args }) => lastExplicitLongFlagValue(args, [], "profile"),
  });
  const profileToken =
    explicitProfileFlag !== undefined
      ? explicitProfileFlag
      : profileFlag !== DEFAULT_PROFILE
        ? profileFlag
        : Option.isSome(commandSettings.profileEnvValue) &&
            commandSettings.profileEnvValue.value.length > 0
          ? commandSettings.profileEnvValue.value
          : undefined;
  // A profile file path is saved absolute, so later commands find it from any folder. It is
  // joined to the working directory without normalizing `..`, which `path.resolve` would collapse
  // lexically: through a symlink, that can name a different file than the one just loaded.
  const savedProfile =
    profileToken === undefined ||
    isBuiltinProfileName(profileToken.toLowerCase()) ||
    path.isAbsolute(profileToken)
      ? profileToken
      : `${runtimeInfo.cwd}${path.sep}${profileToken}`;
  const persistProfileName =
    savedProfile === undefined
      ? Effect.void
      : Effect.gen(function* () {
          yield* saveProfileName(
            fs,
            path,
            path.join(commandSettings.supabaseHome, "profile"),
            savedProfile,
          );
          // Production is the expected state, so only a non-default profile is announced, and
          // only in text output: JSON and stream-json keep stderr free of extra lines.
          if (output.format === "text" && savedProfile.toLowerCase() !== DEFAULT_PROFILE) {
            yield* output.info(
              `Saved profile ${JSON.stringify(savedProfile)} as the default for future commands.`,
            );
          }
        });

  let tokenName: string | undefined;
  if (Option.isSome(flags.session) || Option.isSome(flags.code)) {
    if (Option.isNone(flags.session) || Option.isNone(flags.code)) {
      return yield* new LoginRelaySessionError({
        message: "--session and --code must be used together.",
      });
    }
    if (Option.isSome(flags.token) || Option.isSome(flags.name)) {
      return yield* new LoginRelaySessionError({
        message:
          "--token and --name cannot be used with --session and --code. The token name was set " +
          "when the link was made.",
      });
    }
    tokenName = yield* finishRelayLogin({
      sessionId: flags.session.value,
      code: flags.code.value,
    });
  } else {
    // The relay arm is read only on the no-terminal error, so a login that succeeds never
    // requests it.
    const resolved = yield* resolveToken(flags).pipe(
      Effect.map((token) => ({ token })),
      Effect.catchTag("LoginMissingTokenError", (error) =>
        Effect.gen(function* () {
          const inRelayArm =
            (yield* agentDetected) &&
            (yield* readRelayLoginArm({ entryPoint: "login_error" })) === "relay";
          if (!inRelayArm) return yield* error;
          return {
            link: yield* startRelayLogin({ tokenName: flags.name }).pipe(
              Effect.catchTag("LoginRelaySessionError", (cause) =>
                Effect.fail(
                  new LoginMissingTokenError({
                    message: `${error.message}\nCould not create a login link: ${cause.message}`,
                  }),
                ),
              ),
            ),
          };
        }),
      ),
    );
    if ("link" in resolved) {
      const profileArg =
        profileToken === undefined
          ? ""
          : ` --profile ${shellQuoteArgument(profileToken, currentShellPlatform())}`;
      return {
        output: {
          message: RELAY_LINK_MESSAGE,
          login_url: resolved.link.loginUrl,
          session_id: resolved.link.sessionId,
          next_command: `supabase login${profileArg} --session ${resolved.link.sessionId} --code <code>`,
        },
        hookData: { claudeHint },
      } as const;
    }
    if (Option.isSome(resolved.token)) {
      const token = resolved.token.value;
      yield* credentials
        .saveAccessToken(token)
        .pipe(
          Effect.catchTag("InvalidAccessTokenError", (cause) =>
            Effect.fail(
              new LoginSaveTokenError({ message: `cannot save provided token: ${cause.message}` }),
            ),
          ),
        );
      yield* postLoginTelemetry({ token, method: "token" });
    } else {
      if (output.format !== "text") {
        return yield* new LoginMissingTokenError({
          message: LOGIN_MISSING_TOKEN_MACHINE_OUTPUT_MESSAGE,
        });
      }
      tokenName = yield* browserLogin({ openBrowser: !flags.noBrowser, tokenName: flags.name });
    }
  }

  yield* persistProfileName;
  return {
    output: {
      ...(tokenName === undefined ? {} : { token_name: tokenName }),
      message: LOGIN_SUCCESS_MESSAGE,
    },
    hookData: { claudeHint },
  } as const;
});

const resolveToken = Effect.fnUntraced(function* (flags: LoginFlags) {
  if (Option.isSome(flags.token)) return Option.some(flags.token.value);
  const cliSettings = yield* CommandSettings;
  if (Option.isSome(cliSettings.accessToken)) {
    return Option.some(Redacted.value(cliSettings.accessToken.value));
  }
  const stdin = yield* Stdin;
  if (!stdin.isTTY) {
    const piped = yield* stdin.readPipedText;
    if (Option.isSome(piped)) return Option.some(piped.value);
    return yield* new LoginMissingTokenError({ message: LOGIN_MISSING_TOKEN_MESSAGE });
  }
  return Option.none<string>();
});
