import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import type { ENVIRONMENT_NAMES } from "./env-environment.ts";
import { refineEnvironmentApiError } from "./env-api-errors.ts";
import { EnvListNetworkError, EnvListUnexpectedStatusError } from "./env.errors.ts";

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

/**
 * Reads an environment's secrets and variables at once, sorted by name. Fails if either list
 * fails, naming the permission and OAuth scope when one is missing.
 */
export const fetchEnvironmentEntries = Effect.fn("env.entries")(function* (input: {
  readonly ref: string;
  readonly environment: (typeof ENVIRONMENT_NAMES)[number];
}) {
  const api = yield* CommandPlatformApi;
  const secrets = api.v2
    .listEnvironmentSecrets(input)
    .pipe(
      Effect.catch(mapListError("secrets")),
      Effect.catchTag("EnvListUnexpectedStatusError", refineEnvironmentApiError("secrets:read")),
    );
  const variables = api.v2
    .listEnvironmentVariables(input)
    .pipe(
      Effect.catch(mapListError("variables")),
      Effect.catchTag(
        "EnvListUnexpectedStatusError",
        refineEnvironmentApiError("environment:read"),
      ),
    );
  const [secretList, variableList] = yield* Effect.all([secrets, variables], { concurrency: 2 });
  yield* Effect.annotateCurrentSpan({
    "env.secret_count": secretList.data.length,
    "env.variable_count": variableList.data.length,
  });
  return [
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
});
