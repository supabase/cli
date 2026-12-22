import { Effect } from "effect";

import { CommandPlatformApi } from "../../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../../command-internal/command-executor.ts";
import { mapHttpError } from "../../../../command-internal/http-errors.ts";
import { refineEnvironmentApiError } from "../env-api-errors.ts";
import { EnvListNetworkError, EnvListUnexpectedStatusError } from "../env.errors.ts";
import type { EnvListFlags } from "./list.command.ts";

const mapListError = (what: "secrets" | "variables") =>
  mapHttpError({
    networkError: EnvListNetworkError,
    statusError: EnvListUnexpectedStatusError,
    networkMessage: (cause) => `failed to list the environment's ${what}: ${cause}`,
    statusMessage: (status, body) =>
      `Unexpected status ${status} listing the environment's ${what}: ${body}`,
  });

export interface EnvEntry {
  readonly name: string;
  readonly kind: "secret" | "variable";
  /** Present for variables only: secret values are never returned. */
  readonly value?: string;
  readonly created_at: string;
  readonly updated_at: string;
}

// Code-point order, so the merged list sorts the same everywhere; the API sorts each list by
// database collation.
const byName = (a: EnvEntry, b: EnvEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export const envList = Effect.fn("env.list")(function* (flags: EnvListFlags, ref: string) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const { environment } = flags;
  yield* Effect.annotateCurrentSpan("env.environment", environment);

  const secrets = api.v2
    .listEnvironmentSecrets({ ref, environment })
    .pipe(
      Effect.catch(mapListError("secrets")),
      Effect.catchTag("EnvListUnexpectedStatusError", refineEnvironmentApiError("secrets:read")),
    );
  const variables = api.v2
    .listEnvironmentVariables({ ref, environment })
    .pipe(
      Effect.catch(mapListError("variables")),
      Effect.catchTag(
        "EnvListUnexpectedStatusError",
        refineEnvironmentApiError("environment:read"),
      ),
    );
  const [secretList, variableList] = yield* ux.task(
    "Listing secrets and variables...",
    Effect.all([secrets, variables], { concurrency: 2 }),
  );

  const entries: ReadonlyArray<EnvEntry> = [
    ...secretList.data.map(({ id, attributes }): EnvEntry => ({
      name: id,
      kind: "secret",
      ...attributes,
    })),
    ...variableList.data.map(({ id, attributes }): EnvEntry => ({
      name: id,
      kind: "variable",
      ...attributes,
    })),
  ].sort(byName);
  yield* Effect.annotateCurrentSpan({
    "env.secret_count": secretList.data.length,
    "env.variable_count": variableList.data.length,
  });

  return { output: { project_ref: ref, environment, entries } };
});
