import { Context, Effect, Option } from "effect";

export type RelayLoginArmValue = "control" | "relay";

export type RelayLoginEntryPoint = "hint" | "login_error";

// The session ID names a key file, so it must not carry path separators.
export const RELAY_LOGIN_SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

interface RelayLoginArmReadOptions {
  readonly entryPoint: RelayLoginEntryPoint;
}

interface RelayLoginArmShape {
  /**
   * Which login behavior this device gets, or `undefined` for today's: not an agent, CI,
   * telemetry off, or no `control`/`relay` answer. A read can make a network request, so read it
   * only where a logged-out agent is stuck, never on a command that succeeds.
   */
  readonly read: (
    options: RelayLoginArmReadOptions,
  ) => Effect.Effect<RelayLoginArmValue | undefined>;
  readonly reportSession: (options: { readonly sessionId: string }) => Effect.Effect<void>;
}

export class RelayLoginArm extends Context.Service<RelayLoginArm, RelayLoginArmShape>()(
  "supabase/telemetry/RelayLoginArm",
) {}

export const readRelayLoginArm = (options: RelayLoginArmReadOptions) =>
  Effect.serviceOption(RelayLoginArm).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<RelayLoginArmValue | undefined>(undefined),
        onSome: (arm) => arm.read(options),
      }),
    ),
  );

export const reportRelayLoginSession = (options: { readonly sessionId: string }) =>
  RELAY_LOGIN_SESSION_ID_PATTERN.test(options.sessionId)
    ? Effect.serviceOption(RelayLoginArm).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (arm) => arm.reportSession(options),
          }),
        ),
      )
    : Effect.void;
