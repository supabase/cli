import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { encodeSortedJson, encodeYaml } from "../../../command-internal/output.encoders.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import { encodeBannedIpsToml } from "../network-bans.encoders.ts";
import {
  NetworkBansEnvNotSupportedError,
  NetworkBansGetNetworkError,
  NetworkBansGetUnexpectedStatusError,
} from "../network-bans.errors.ts";
import type { NetworkBansGetFlags } from "./get.command.ts";
import { bannedIpsHeading, bannedIpsList } from "../network-bans.format.ts";

const mapGetError = mapHttpError({
  networkError: NetworkBansGetNetworkError,
  statusError: NetworkBansGetUnexpectedStatusError,
  networkMessage: (cause) => `failed to list network bans: ${cause}`,
  statusMessage: (status, body) => `unexpected list bans status ${status}: ${body}`,
});

export const networkBansGet = Effect.fn("network-bans.get")(function* (flags: NetworkBansGetFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  yield* Effect.gen(function* () {
    const ref = yield* resolveProjectTarget(flags);

    yield* Effect.gen(function* () {
      const fetching =
        output.format === "text" ? yield* output.task("Fetching network bans...") : undefined;
      const response = yield* api.v1.listAllNetworkBans({ ref }).pipe(
        Effect.tapError(() => fetching?.fail() ?? Effect.void),
        Effect.catch(mapGetError),
      );
      yield* fetching?.clear ?? Effect.void;

      const outputFlagFormat = Option.getOrUndefined(outputFlag);

      // Skips the stderr heading for json/stream-json output, but only when -o/--output
      // is unset, since that flag takes priority.
      if (
        outputFlagFormat === undefined &&
        (output.format === "json" || output.format === "stream-json")
      ) {
        yield* output.success("", response);
        return;
      }

      // Emitted here so --output env still prints this heading before erroring below.
      yield* output.raw(
        outputFlagFormat === undefined ? bannedIpsHeading() : "DB banned IPs:\n",
        "stderr",
      );

      if (outputFlagFormat === "env") {
        return yield* new NetworkBansEnvNotSupportedError({
          message: "--output env flag is not supported",
        });
      }
      if (outputFlagFormat === "yaml") {
        yield* output.raw(encodeYaml(response.banned_ipv4_addresses));
        return;
      }
      if (outputFlagFormat === "toml") {
        yield* output.raw(encodeBannedIpsToml(response.banned_ipv4_addresses));
        return;
      }

      // Default output, and `--output pretty`, which aliases to json.
      yield* output.raw(
        outputFlagFormat === undefined
          ? bannedIpsList(response.banned_ipv4_addresses)
          : encodeSortedJson(response.banned_ipv4_addresses),
      );
    }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
