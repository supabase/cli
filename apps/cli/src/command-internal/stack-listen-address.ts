import { Effect } from "effect";
import type { ListenAddress, Stack } from "@supabase/stack/effect";
import type { StackRuntime } from "./stack-runtime.ts";

/** Printed once after a start or restart leaves a native stack listening on every interface. */
export const WIDE_LISTEN_ADDRESS_WARNING =
  "The stack listens on every network interface (0.0.0.0), so anyone who can reach this machine can reach its public service ports (the API, Studio, the database and the pooler). Studio queries the database without a sign-in, the API accepts the local development keys, and Postgres accepts the database password; use it only on trusted networks.";

/** Why a Docker or Podman stack, and the Docker-based `supabase start`, reject `listen_address = "127.0.0.1"`. */
const CONTAINER_LOOPBACK_MESSAGE =
  "Listening on 127.0.0.1 only is not supported for Docker or Podman stacks, which always listen on every interface";

const CONTAINER_LOOPBACK_SUGGESTION =
  "Remove `[local] listen_address` (or SUPABASE_LOCAL_LISTEN_ADDRESS), or set it to 0.0.0.0. Only the native runtime can listen on 127.0.0.1 alone.";

/** Container engines publish every port on every interface, so a loopback-only request cannot be honored. */
export const containerLoopbackRejection = (address: ListenAddress | undefined) =>
  address === "127.0.0.1"
    ? { message: CONTAINER_LOOPBACK_MESSAGE, suggestion: CONTAINER_LOOPBACK_SUGGESTION }
    : undefined;

/**
 * The address a start launches its owner on. A native start without the setting asks for
 * loopback, so it never inherits a wider default; a container engine always listens on every
 * interface, so it carries the configured value as is.
 */
export const requestedListenAddress = (
  runtime: StackRuntime,
  configured: ListenAddress | undefined,
): ListenAddress | undefined => (runtime === "native" ? (configured ?? "127.0.0.1") : configured);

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
