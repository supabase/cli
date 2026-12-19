import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../../command-internal/command-executor.ts";
import { mapHttpError, sanitizeInlineName } from "../../../../command-internal/http-errors.ts";
import { resolveProjectTarget } from "../../../../command-internal/target/resolve-project-target.ts";
import { refineEnvironmentApiError } from "../env-api-errors.ts";
import { fetchEnvironmentEntries } from "../env-entries.ts";
import {
  type EnvNotEnabledError,
  type EnvPermissionDeniedError,
  type EnvRootProjectRequiredError,
  EnvUnsetInputError,
  EnvUnsetNetworkError,
  EnvUnsetNotFoundError,
  EnvUnsetUnexpectedStatusError,
} from "../env.errors.ts";
import { validateName } from "../set/set.handler.ts";
import type { EnvUnsetFlags } from "./unset.command.ts";

const mapUnsetError = mapHttpError({
  networkError: EnvUnsetNetworkError,
  statusError: EnvUnsetUnexpectedStatusError,
  networkMessage: (cause) => `failed to unset the environment value: ${cause}`,
  statusMessage: (status, body) =>
    `Unexpected status ${status} unsetting the environment value: ${body}`,
});

const notFound = ({ name, environment }: EnvUnsetFlags) =>
  new EnvUnsetNotFoundError({
    message: `No secret or variable named ${sanitizeInlineName(name)} on the ${environment} environment.`,
    suggestion: `Run \`supabase env list --environment ${environment}\` to see its names.`,
  });

/** A 404 means someone removed the name since the lookup; anything else gets the shared mapping. */
const refineUnsetError =
  (flags: EnvUnsetFlags, kind: "secret" | "variable") =>
  (
    error: EnvUnsetUnexpectedStatusError,
  ): Effect.Effect<
    never,
    | EnvUnsetNotFoundError
    | EnvUnsetUnexpectedStatusError
    | EnvNotEnabledError
    | EnvRootProjectRequiredError
    | EnvPermissionDeniedError
  > =>
    error.status === 404
      ? Effect.fail(notFound(flags))
      : refineEnvironmentApiError(kind === "secret" ? "secrets:write" : "environment:write")(error);

/** Rejects an invalid name before the project lookup, then resolves the parent. */
export const resolveEnvUnsetProject = Effect.fn("env.unset.resolveProject")(function* (
  flags: EnvUnsetFlags,
) {
  const nameIssue = validateName(flags.name);
  if (Option.isSome(nameIssue)) {
    return yield* new EnvUnsetInputError({ message: `Invalid name: ${nameIssue.value}` });
  }
  return yield* resolveProjectTarget(flags, { parent: true });
});

export const envUnset = Effect.fn("env.unset")(function* (flags: EnvUnsetFlags, ref: string) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const { name, environment } = flags;
  yield* Effect.annotateCurrentSpan("env.environment", environment);

  // The delete endpoints match on kind as well as name, so look the kind up first.
  const entries = yield* ux.task(
    `Looking up ${sanitizeInlineName(name)}...`,
    fetchEnvironmentEntries({ ref, environment }),
  );
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return yield* notFound(flags);
  const { kind } = entry;
  yield* Effect.annotateCurrentSpan("env.kind", kind);

  yield* ux.requireHostedMutationConsent({
    action: `Unset ${kind} ${sanitizeInlineName(name)} on the ${environment} environment`,
  });

  const input = { ref, environment, name };
  const remove =
    kind === "secret"
      ? api.v2.deleteEnvironmentSecret(input)
      : api.v2.deleteEnvironmentVariable(input);
  yield* ux
    .task(`Unsetting ${kind}...`, remove)
    .pipe(
      Effect.catch(mapUnsetError),
      Effect.catchTag("EnvUnsetUnexpectedStatusError", refineUnsetError(flags, kind)),
    );

  return {
    output: {
      project_ref: ref,
      environment,
      name,
      kind,
      message: "Finished supabase env unset.",
    },
  } as const;
});
