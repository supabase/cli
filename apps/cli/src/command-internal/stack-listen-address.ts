import { Effect } from "effect";
import type { Stack } from "@supabase/stack/effect";
import type { StackRuntime } from "./stack-runtime.ts";

/** Printed once after a start or restart leaves a native stack listening on every interface. */
export const WIDE_LISTEN_ADDRESS_WARNING =
  "The stack listens on every network interface (0.0.0.0). Anyone who can reach this machine can call the API with the local development keys and connect to Postgres with the database password; use it only on trusted networks.";

/** Container engines always listen on every interface, so only a native stack's widened address is news. */
export const warnWideListenAddress = Effect.fn("StackListenAddress.warnIfWide")(function* (
  stack: Pick<Stack, "listenAddress">,
  runtime: StackRuntime,
  warn: (message: string) => Effect.Effect<void>,
) {
  if (runtime !== "native") return;
  if ((yield* stack.listenAddress.get) === "0.0.0.0") yield* warn(WIDE_LISTEN_ADDRESS_WARNING);
});
