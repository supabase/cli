import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { Effect } from "effect";

import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import {
  PostgresConfigInvalidConfigValueError,
  PostgresConfigUpdateNetworkError,
  PostgresConfigUpdateSerializeError,
  PostgresConfigUpdateUnexpectedStatusError,
  PostgresConfigUpdateUnmarshalError,
} from "../postgres-config.errors.ts";
import {
  fetchCurrentPostgresConfig,
  normalizeTimeoutConfig,
  parseConfigValue,
  putPostgresConfig,
  postgresConfigResult,
} from "../postgres-config.shared.ts";
import type { PostgresConfigUpdateFlags } from "./update.command.ts";

export const postgresConfigUpdate = Effect.fn("postgres-config.update")(function* (
  flags: PostgresConfigUpdateFlags,
) {
  const ux = yield* CommandUX;
  const nextOverrides: Record<string, string> = {};
  for (const config of flags.config) {
    const splits = config.split("=");
    if (splits.length !== 2) {
      return yield* new PostgresConfigInvalidConfigValueError({ input: config });
    }
    nextOverrides[splits[0] ?? ""] = splits[1] ?? "";
  }

  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  const preserved = flags.replaceExistingOverrides
    ? {}
    : yield* ux.task("Updating Postgres config...", fetchCurrentPostgresConfig(ref));

  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(nextOverrides)) {
    changes[key] = parseConfigValue(value);
  }

  if (flags.noRestart) {
    changes["restart_database"] = false;
  }

  normalizeTimeoutConfig(changes);
  normalizeTimeoutConfig(preserved);

  yield* ux.requireHostedMutationConsent({
    action: "Update the Postgres config overrides",
    details: [
      ...(flags.replaceExistingOverrides ? ["Replaces all existing overrides"] : []),
      ...Object.entries(nextOverrides).map(([key, value]) => `Set ${key} = ${value}`),
      ...(flags.noRestart ? ["Does not restart the database"] : []),
    ],
  });

  const updated = yield* ux.task(
    "Updating Postgres config...",
    putPostgresConfig(
      ref,
      { changes, preserved },
      {
        serializeError: (args) => new PostgresConfigUpdateSerializeError(args),
        networkError: PostgresConfigUpdateNetworkError,
        statusError: PostgresConfigUpdateUnexpectedStatusError,
        parseError: (args) => new PostgresConfigUpdateUnmarshalError(args),
        networkMessage: (description) => `failed to update config overrides: ${description}`,
        statusMessage: (status, body) =>
          `unexpected update config overrides status ${status}: ${body}`,
        parseMessage: (description) => `failed to parse update response: ${description}`,
      },
    ),
  );
  return yield* postgresConfigResult(updated);
});
