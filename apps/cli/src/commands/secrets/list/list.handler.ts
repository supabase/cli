import type { V1ListAllSecretsOutput } from "@supabase/api/effect";
import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SecretsEnvNotSupportedError,
  SecretsListNetworkError,
  SecretsListUnexpectedStatusError,
} from "../secrets.errors.ts";
import type { SecretsListFlags } from "./list.command.ts";

type Secrets = typeof V1ListAllSecretsOutput.Type;

const mapListError = mapHttpError({
  networkError: SecretsListNetworkError,
  statusError: SecretsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list secrets: ${cause}`,
  statusMessage: (status, body) => `unexpected list secrets status ${status}: ${body}`,
});

function sortSecrets(secrets: Secrets): Secrets {
  return [...secrets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export const secretsList = Effect.fn("secrets.list")(function* (
  _flags: SecretsListFlags,
  ref: string,
) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  const fetching = output.format === "text" ? yield* output.task("Fetching secrets...") : undefined;
  const response = yield* api.v1.listAllSecrets({ ref }).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapListError),
  );
  yield* fetching?.clear ?? Effect.void;

  const sorted = sortSecrets(response);
  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new SecretsEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  return { output: { secrets: sorted, message: "" as const } };
});
