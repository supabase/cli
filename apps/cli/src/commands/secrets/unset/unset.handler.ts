import type { V1ListAllSecretsOutput } from "@supabase/api/effect";
import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapHttpError, sanitizeInlineName } from "../../../command-internal/http-errors.ts";
import {
  SecretsListNetworkError,
  SecretsListUnexpectedStatusError,
  SecretsNoArgumentsError,
  SecretsUnsetInputError,
  SecretsUnsetNetworkError,
  SecretsUnsetUnexpectedStatusError,
} from "../secrets.errors.ts";
import type { SecretsUnsetFlags } from "./unset.command.ts";

type Secrets = typeof V1ListAllSecretsOutput.Type;

// The `--all` path lists secrets first, so it shares the LIST error pair
// with the `list` handler.
const mapListErrorForUnset = mapHttpError({
  networkError: SecretsListNetworkError,
  statusError: SecretsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list secrets: ${cause}`,
  statusMessage: (status, body) => `unexpected list secrets status ${status}: ${body}`,
});

const mapUnsetError = mapHttpError({
  networkError: SecretsUnsetNetworkError,
  statusError: SecretsUnsetUnexpectedStatusError,
  networkMessage: (cause) => `failed to delete secrets: ${cause}`,
  statusMessage: (_status, body) => `Unexpected error unsetting project secrets: ${body}`,
});

export const resolveUnsetProject = Effect.fn("secrets.unset.resolveProject")(function* (
  flags: SecretsUnsetFlags,
) {
  if (flags.all && flags.names.length > 0) {
    return yield* new SecretsUnsetInputError({
      message: "Pass secret names or --all, not both. Nothing was unset.",
    });
  }
  if (!flags.all && flags.names.length === 0) {
    return yield* new SecretsNoArgumentsError({
      message: "No secret names given. Nothing was unset.",
      suggestion:
        "Pass the names to unset, or --all to unset every secret (add --dry-run to preview).",
    });
  }

  return yield* resolveProjectTarget(flags);
});

export const secretsUnset = Effect.fn("secrets.unset")(function* (
  flags: SecretsUnsetFlags,
  ref: string,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  let names: ReadonlyArray<string> = flags.names;

  if (flags.all) {
    const all: Secrets = yield* api.v1
      .listAllSecrets({ ref })
      .pipe(Effect.catch(mapListErrorForUnset));
    names = all.filter((s) => !s.name.startsWith("SUPABASE_")).map((s) => s.name);
  }

  const result = (message: string) => ({
    output: { project_ref: ref, count: names.length, names, dry_run: flags.dryRun, message },
  });
  if (names.length === 0) return result("You have not set any function secrets, nothing to do.");

  yield* Effect.annotateCurrentSpan({
    "secret.count": names.length,
    "secret.dry_run": flags.dryRun,
  });

  if (flags.dryRun) {
    return result("Dry run: no secrets were unset.");
  }

  yield* ux.requireHostedMutationConsent({
    action: `Unset ${names.length} ${names.length === 1 ? "secret" : "secrets"}`,
    details: ["Secrets to unset:", ...names.map((name) => ` • ${sanitizeInlineName(name)}`)],
  });

  yield* ux
    .task("Unsetting secrets...", api.v1.bulkDeleteSecrets({ ref, body: names }))
    .pipe(Effect.catch(mapUnsetError));
  return result("Finished supabase secrets unset.");
});
