import { Config, ConfigProvider, Effect, Option, Predicate } from "effect";

import { CommandSettings } from "../config/command-settings.service.ts";
import { Tty } from "../shared/runtime/tty.service.ts";
import {
  type RelayLoginArmValue,
  readRelayLoginArm,
} from "../shared/telemetry/relay-login-arm.service.ts";
import { emitNudge } from "./nudge.ts";
import { DEFAULT_PROFILE, dashboardUrl } from "./profile.ts";

const MISSING_LOGIN_TAGS: ReadonlySet<string> = new Set([
  "AccessTokenRequiredError",
  "DbAdvisorsNotLoggedInError",
  "DbQueryLoginRequiredError",
  "LoginMissingTokenError",
  "SsoAccessTokenError",
]);

const isTaggedMissingLogin = (
  u: unknown,
): u is {
  readonly _tag: string;
  readonly profile?: unknown;
  readonly dashboardUrl?: unknown;
  readonly profileSource?: unknown;
} =>
  Predicate.hasProperty(u, "_tag") && typeof u._tag === "string" && MISSING_LOGIN_TAGS.has(u._tag);

const missingLoginError = (error: unknown) => {
  if (isTaggedMissingLogin(error)) return error;
  if (Predicate.hasProperty(error, "cause") && isTaggedMissingLogin(error.cause))
    return error.cause;
  return undefined;
};

export const isMissingLoginError = (error: unknown): boolean =>
  missingLoginError(error) !== undefined;

const hinted = new WeakSet<object>();
const relayArms = new WeakMap<object, RelayLoginArmValue | undefined>();

// `supabase login` prints the link only when stdin is not a terminal, so the hint must not
// promise one to an agent whose stdin is.
const readRelayArmForHint = Effect.gen(function* () {
  const tty = yield* Effect.serviceOption(Tty);
  if (Option.isSome(tty) && tty.value.stdinIsTty) return undefined;
  return yield* readRelayLoginArm({ entryPoint: "hint" });
});

export const resolveRelayArmForHint = Effect.fnUntraced(function* (options: {
  readonly error: unknown;
}) {
  const { error } = options;
  if (!Predicate.isObject(error) || relayArms.has(error)) return;
  if (missingLoginError(error)?._tag === "LoginMissingTokenError") return;
  relayArms.set(error, yield* readRelayArmForHint);
});

const signUpUrl = (dashboard: string): string => {
  const url = URL.canParse(dashboard) ? new URL(dashboard) : new URL(dashboardUrl(DEFAULT_PROFILE));
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/sign-up`;
  url.username = "";
  url.password = "";
  return url.href;
};

/** Does not check agent mode: callers must, or humans see the hint. */
export const emitAgentSignupHint = Effect.fnUntraced(function* (options: {
  readonly error: unknown;
}) {
  const { error } = options;
  if (Predicate.isObject(error)) {
    if (hinted.has(error)) return;
    hinted.add(error);
  }
  const stamped = missingLoginError(error);
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(CommandSettings));
  const profile =
    typeof stamped?.profile === "string" ? stamped.profile : (settings?.profile ?? DEFAULT_PROFILE);
  const source =
    typeof stamped?.profileSource === "string"
      ? stamped.profileSource
      : (settings?.profileSource ?? "builtin");
  // With SUPABASE_PROFILE set, a bare `supabase login` logs in to that profile instead.
  const profileEnv = yield* Config.option(Config.String("SUPABASE_PROFILE"))
    .parse(yield* ConfigProvider.ConfigProvider)
    .pipe(Effect.orElseSucceed(() => Option.none<string>()));
  const envNamesProfile = Option.isSome(profileEnv) && profileEnv.value.length > 0;
  const login =
    source !== "builtin"
      ? "`supabase login` with the same profile as your command (`--profile` or `SUPABASE_PROFILE`)"
      : profile === DEFAULT_PROFILE && !envNamesProfile
        ? "`supabase login`"
        : `\`supabase login --profile ${profile}\``;
  if (stamped?._tag === "LoginMissingTokenError") {
    yield* emitNudge(
      [
        "You can't log in for your human. If commands that use your Supabase account (like `supabase projects list`) already work, you're logged in and can carry on. Otherwise stop and:",
        `  1. Ask them to run ${login} in their own terminal`,
        "  2. Continue once they tell you they are logged in",
      ].join("\n"),
    ).pipe(Effect.catchDefect(() => Effect.void));
    return;
  }
  const dashboard =
    typeof stamped?.dashboardUrl === "string"
      ? stamped.dashboardUrl
      : typeof stamped?.profile === "string"
        ? dashboardUrl(stamped.profile)
        : (settings?.dashboardUrl ?? dashboardUrl(profile));
  const arm =
    Predicate.isObject(error) && relayArms.has(error)
      ? relayArms.get(error)
      : yield* readRelayArmForHint;
  const relay = arm === "relay";
  yield* emitNudge(
    [
      "This needs a Supabase account. You can't sign up or log in for your human, so stop and:",
      `  1. If your human has no Supabase account, ask them to sign up at ${signUpUrl(dashboard)}`,
      relay
        ? `  2. Run ${login} and give your human the link it prints`
        : `  2. Ask them to run ${login} in their own terminal`,
      "  3. Re-run your command",
    ].join("\n"),
  ).pipe(Effect.catchDefect(() => Effect.void));
});
