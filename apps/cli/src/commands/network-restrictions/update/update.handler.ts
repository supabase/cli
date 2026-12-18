import { Effect, Result } from "effect";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { partitionPatchedCidrs, validateAndPartitionCidrs } from "../network-restrictions.cidr.ts";
import {
  NetworkRestrictionsInvalidCidrError,
  NetworkRestrictionsPrivateIpError,
  NetworkRestrictionsUpdateNetworkError,
  NetworkRestrictionsUpdateUnexpectedStatusError,
} from "../network-restrictions.errors.ts";
import type { NetworkRestrictionsUpdateFlags } from "./update.command.ts";

// Both POST `/apply` and PATCH `/network-restrictions` use the same message
// strings; we route through one mapper and discriminate downstream by the
// tagged error class.
const mapUpdateError = mapHttpError({
  networkError: NetworkRestrictionsUpdateNetworkError,
  statusError: NetworkRestrictionsUpdateUnexpectedStatusError,
  networkMessage: (cause) => `failed to apply network restrictions: ${cause}`,
  statusMessage: (_status, body) => `failed to apply network restrictions: ${body}`,
});

export const networkRestrictionsUpdate = Effect.fn("network-restrictions.update")(function* (
  flags: NetworkRestrictionsUpdateFlags,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  // Validate every input before any I/O, so a malformed CIDR short-circuits without
  // resolving the ref or writing the linked-project cache.
  const validation = validateAndPartitionCidrs(flags.dbAllowCidr, flags.bypassCidrChecks);
  if (Result.isFailure(validation)) {
    const { kind, input } = validation.failure;
    if (kind === "invalid") {
      return yield* new NetworkRestrictionsInvalidCidrError({ input });
    }
    return yield* new NetworkRestrictionsPrivateIpError({ input });
  }
  const { v4, v6 } = validation.success;

  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  yield* ux.requireHostedMutationConsent({
    action: flags.append
      ? "Append to the network restrictions"
      : "Replace the network restrictions",
    details: [`IPv4: ${v4.join(", ") || "(none)"}`, `IPv6: ${v6.join(", ") || "(none)"}`],
  });

  yield* Effect.annotateCurrentSpan({
    "network_restrictions.strategy": flags.append ? "append" : "replace",
    "network_restrictions.cidr_v4_count": v4.length,
    "network_restrictions.cidr_v6_count": v6.length,
  });

  if (flags.append) {
    const response = yield* ux
      .task(
        "Updating network restrictions...",
        api.v1.patchNetworkRestrictions({
          ref,
          add: { dbAllowedCidrs: v4, dbAllowedCidrsV6: v6 },
        }),
      )
      .pipe(Effect.catch(mapUpdateError));
    // The PATCH response always renders as `&[]`/`&[...]`, never `<nil>`; partition
    // returns concrete arrays to match, even when a type has no items.
    const partitioned = partitionPatchedCidrs(response.config.dbAllowedCidrs);
    return {
      output: { ...response, message: "" as const },
      hookData: { ...partitioned, applied: response.status === "applied" },
    };
  } else {
    const response = yield* ux
      .task(
        "Updating network restrictions...",
        api.v1.updateNetworkRestrictions({
          ref,
          dbAllowedCidrs: v4,
          dbAllowedCidrsV6: v6,
        }),
      )
      .pipe(Effect.catch(mapUpdateError));
    // POST /apply prints the response field directly; an omitted array renders as `<nil>`.
    return {
      output: { ...response, message: "" as const },
      hookData: {
        v4: response.config.dbAllowedCidrs,
        v6: response.config.dbAllowedCidrsV6,
        applied: response.status === "applied",
      },
    };
  }
});
