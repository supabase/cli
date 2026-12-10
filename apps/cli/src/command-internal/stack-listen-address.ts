import { Effect } from "effect";
import type { Stack } from "@supabase/stack/effect";
import type { StackRuntime } from "./stack-runtime.ts";

/** Printed once after a start or restart leaves a native stack listening on every interface. */
export const WIDE_LISTEN_ADDRESS_WARNING =
  "The stack listens on every network interface (0.0.0.0), so anyone who can reach this machine can reach every stack port. Studio queries the database without a sign-in, the API accepts the local development keys, and Postgres accepts the database password; use it only on trusted networks.";

/**
 * The warning a start or restart prints, read before it reports success so a failed read cannot
 * follow a success message. Container engines always listen on every interface, so only a native
 * stack's widened address is news.
 */
export const wideListenAddressWarning = Effect.fn("StackListenAddress.warning")(function* (
  stack: Pick<Stack, "listenAddress">,
  runtime: StackRuntime,
) {
  if (runtime !== "native") return undefined;
  return (yield* stack.listenAddress.get) === "0.0.0.0" ? WIDE_LISTEN_ADDRESS_WARNING : undefined;
});
