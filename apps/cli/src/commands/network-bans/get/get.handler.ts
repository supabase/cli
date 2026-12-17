import { Effect, Option } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  NetworkBansEnvNotSupportedError,
  NetworkBansGetNetworkError,
  NetworkBansGetUnexpectedStatusError,
} from "../network-bans.errors.ts";
import type { NetworkBansGetFlags } from "./get.command.ts";

const mapGetError = mapHttpError({
  networkError: NetworkBansGetNetworkError,
  statusError: NetworkBansGetUnexpectedStatusError,
  networkMessage: (cause) => `failed to list network bans: ${cause}`,
  statusMessage: (status, body) => `unexpected list bans status ${status}: ${body}`,
});
export const networkBansGet = Effect.fn("network-bans.get")(function* (flags: NetworkBansGetFlags) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const response = yield* ux
    .task("Fetching network bans...", api.v1.listAllNetworkBans({ ref }))
    .pipe(Effect.catch(mapGetError));
  const outputFlag = yield* OutputFlag;
  yield* ux.writeStderrLine("DB banned IPs:", { suppressInMachineMode: Option.isNone(outputFlag) });
  if (Option.getOrUndefined(outputFlag) === "env")
    return yield* new NetworkBansEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  return { output: { ...response, message: "" } } as const;
});
