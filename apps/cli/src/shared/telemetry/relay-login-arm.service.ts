import { Config, Context, Effect, Option } from "effect";

import { parseBoolLiteral } from "../config/config-bool.ts";

/** Off unless `SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true, so no build asks PostHog for the relay arm. */
export const detectRelayLoginEnabled = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("SUPABASE_EXPERIMENTAL_RELAY_LOGIN"));
  return Option.isSome(raw) && parseBoolLiteral(raw.value) === true;
});

export type RelayLoginArmValue = "control" | "relay";

export type RelayLoginEntryPoint = "hint" | "login_error";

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
  Effect.serviceOption(RelayLoginArm).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (arm) => arm.reportSession(options),
      }),
    ),
  );
