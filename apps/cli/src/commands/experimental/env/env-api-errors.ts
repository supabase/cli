import { Effect, Option, Schema } from "effect";

import {
  EnvNotEnabledError,
  EnvPermissionDeniedError,
  EnvRootProjectRequiredError,
} from "./env.errors.ts";

/** The parts of the Management API's v2 error document, `{ error: { code, ... } }`, read here. */
const ErrorDocument = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    description: Schema.optionalKey(Schema.String),
    missing_permissions: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});
const decodeErrorDocument = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorDocument));

// Matched as written by the API's environments controller; any other 403 stays a status error.
const NOT_ENABLED_DESCRIPTION = "Environment variables aren't enabled for this account yet";

interface StatusError {
  readonly status: number;
  readonly body: string;
}

/**
 * Turns the documented failures of the environment endpoints into errors that say what to do:
 * the feature flag is off, the ref is a branch, or a permission or OAuth scope is missing.
 * `oauthScope` is the scope the request needs; other status errors pass through unchanged.
 */
export const refineEnvironmentApiError =
  (oauthScope: string) =>
  <E extends StatusError>(
    error: E,
  ): Effect.Effect<
    never,
    E | EnvNotEnabledError | EnvRootProjectRequiredError | EnvPermissionDeniedError
  > => {
    const document = Option.getOrUndefined(decodeErrorDocument(error.body))?.error;
    if (document === undefined) return Effect.fail(error);
    if (error.status === 400 && document.code === "environment_root_project_required") {
      return Effect.fail(
        new EnvRootProjectRequiredError({
          message: "Environments belong to the parent project, not to one of its branches.",
          suggestion:
            "Pass the parent project's ref with --remote, or run the command from a directory linked to the parent project.",
        }),
      );
    }
    if (error.status !== 403 || document.code !== "forbidden") return Effect.fail(error);
    if (document.missing_permissions !== undefined && document.missing_permissions.length > 0) {
      return Effect.fail(
        new EnvPermissionDeniedError({
          message: `Missing permission: ${document.missing_permissions.join(", ")}.`,
          suggestion: `Use a token or role with this permission. An OAuth app needs the \`${oauthScope}\` scope.`,
          missingPermissions: document.missing_permissions,
        }),
      );
    }
    if (document.description === NOT_ENABLED_DESCRIPTION) {
      return Effect.fail(
        new EnvNotEnabledError({
          message: "Environments aren't enabled for this organization yet.",
          suggestion:
            "The environments API is in beta. Ask Supabase support to enable it for your organization.",
        }),
      );
    }
    return Effect.fail(error);
  };
