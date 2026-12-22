import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { Effect } from "effect";

import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import {
  PostgresConfigDeleteNetworkError,
  PostgresConfigDeleteSerializeError,
  PostgresConfigDeleteUnexpectedStatusError,
  PostgresConfigDeleteUnmarshalError,
} from "../postgres-config.errors.ts";
import {
  fetchCurrentPostgresConfig,
  putPostgresConfig,
  postgresConfigResult,
} from "../postgres-config.shared.ts";
import type { PostgresConfigDeleteFlags } from "./delete.command.ts";

export const postgresConfigDelete = Effect.fn("postgres-config.delete")(function* (
  flags: PostgresConfigDeleteFlags,
) {
  const ux = yield* CommandUX;
  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  const preserved = yield* ux.task("Deleting Postgres config...", fetchCurrentPostgresConfig(ref));

  const keys = flags.config.map((key) => key.trim());
  for (const key of keys) {
    delete preserved[key];
  }

  const changes = flags.noRestart ? { restart_database: false } : {};

  yield* ux.requireHostedMutationConsent({
    action: "Delete Postgres config overrides",
    details: [
      ...keys.map((key) => `Delete ${key}`),
      ...(flags.noRestart ? ["Does not restart the database"] : []),
    ],
  });

  const updated = yield* ux.task(
    "Deleting Postgres config...",
    putPostgresConfig(
      ref,
      { changes, preserved },
      {
        serializeError: (args) => new PostgresConfigDeleteSerializeError(args),
        networkError: PostgresConfigDeleteNetworkError,
        statusError: PostgresConfigDeleteUnexpectedStatusError,
        parseError: (args) => new PostgresConfigDeleteUnmarshalError(args),
        networkMessage: (description) => `failed to delete config overrides: ${description}`,
        statusMessage: (status, body) =>
          `unexpected delete config overrides status ${status}: ${body}`,
        parseMessage: (description) => `failed to parse delete response: ${description}`,
      },
    ),
  );
  return yield* postgresConfigResult(updated);
});
