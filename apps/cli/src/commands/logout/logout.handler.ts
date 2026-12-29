import { Effect } from "effect";

import { CommandCredentials } from "../../auth/command-credentials.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import { resolveYes } from "../../command-internal/global-flags.ts";
import { CONTEXT_CANCELED_MESSAGE } from "../../shared/output/errors.ts";
import { Output } from "../../shared/output/output.service.ts";
import { promptYesNo } from "../../command-internal/prompt-yes-no.ts";
import { LogoutCancelledError } from "./logout.errors.ts";

const LOGGED_OUT_MSG = "Access token deleted successfully. You are now logged out.";

export const logout = Effect.fn("logout")(function* () {
  const output = yield* Output;
  const credentials = yield* CommandCredentials;
  const telemetryState = yield* TelemetryState;
  // `--yes` or `SUPABASE_YES`, read before scanning stdin, so the env var auto-confirms too.
  const yes = yield* resolveYes;

  const confirmLabel =
    "Do you want to log out? This will remove the access token from your system.";

  // Without auto-confirm, machine output rejects a non-interactive prompt while text
  // can read a piped answer. Auto-confirm still uses the helper to echo the answer.
  const confirmed = yield* !yes && output.format !== "text"
    ? output.promptConfirm(confirmLabel, { defaultValue: false })
    : promptYesNo(output, yes, confirmLabel, false);
  if (!confirmed) {
    return yield* new LogoutCancelledError({ message: CONTEXT_CANCELED_MESSAGE });
  }

  // Return `NotLoggedInError` as a result without sweeping project credentials.
  // The renderer sends its message to stderr in text mode and to stdout in machine modes.
  const notLoggedIn = yield* credentials.deleteAccessToken.pipe(
    Effect.as(undefined),
    Effect.catchTag("NotLoggedInError", (err) => Effect.succeed(err.message)),
  );
  if (notLoggedIn !== undefined) {
    // Still forget the telemetry identity: a stale distinct_id can outlive
    // the token (e.g. the token file was removed manually).
    yield* telemetryState.resetIdentity;
    return { output: { message: notLoggedIn }, alreadyLoggedOut: true };
  }

  // Best-effort sweep of all stored project DB passwords.
  yield* credentials.deleteAllProjectCredentials;

  // Forget the telemetry identity (in-process stamp + persisted distinct_id)
  // so post-logout events fall back to the anonymous device id.
  yield* telemetryState.resetIdentity;

  return { output: { message: LOGGED_OUT_MSG }, alreadyLoggedOut: false };
});
