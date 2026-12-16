import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { isIP } from "node:net";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  NetworkBansInvalidIpError,
  NetworkBansRemoveNetworkError,
  NetworkBansRemoveUnexpectedStatusError,
} from "../network-bans.errors.ts";
import type { NetworkBansRemoveFlags } from "./remove.command.ts";

const mapRemoveError = mapHttpError({
  networkError: NetworkBansRemoveNetworkError,
  statusError: NetworkBansRemoveUnexpectedStatusError,
  networkMessage: (cause) => `failed to remove network bans: ${cause}`,
  statusMessage: (status, body) => `unexpected unban status ${status}: ${body}`,
});

export const networkBansRemove = Effect.fn("network-bans.remove")(function* (
  flags: NetworkBansRemoveFlags,
) {
  const api = yield* CommandPlatformApi;
  // A target resolution error takes precedence over an invalid IP address.
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const ux = yield* CommandUX;
  for (const ip of flags.dbUnbanIp) {
    if (isIP(ip) === 0) {
      return yield* new NetworkBansInvalidIpError({ input: ip });
    }
  }

  yield* ux.requireHostedMutationConsent({
    action: "Remove network bans",
    details: [
      flags.dbUnbanIp.length === 0
        ? "Unban: this machine's IP address"
        : `Unban: ${flags.dbUnbanIp.join(", ")}`,
    ],
  });

  yield* api.v1
    .deleteNetworkBans({
      ref,
      ipv4_addresses: [...flags.dbUnbanIp],
      requester_ip: flags.dbUnbanIp.length === 0,
    })
    .pipe(Effect.catch(mapRemoveError));

  return { output: { message: "Successfully removed network bans." } } as const;
});
