import { Context, Effect, Option } from "effect";

export type RelayLoginArmValue = "control" | "relay";

interface RelayLoginArmShape {
  /**
   * Which login behavior this device gets, or `undefined` for today's: not an agent, CI,
   * telemetry off, or no `control`/`relay` answer. A read can make a network request, so read it
   * only where a logged-out agent is stuck, never on a command that succeeds.
   */
  readonly read: Effect.Effect<RelayLoginArmValue | undefined>;
}

export class RelayLoginArm extends Context.Service<RelayLoginArm, RelayLoginArmShape>()(
  "supabase/telemetry/RelayLoginArm",
) {}

/** Reads the arm where a runtime provides it; `undefined` keeps today's behavior. */
export const readRelayLoginArm = Effect.serviceOption(RelayLoginArm).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed<RelayLoginArmValue | undefined>(undefined),
      onSome: (arm) => arm.read,
    }),
  ),
);
