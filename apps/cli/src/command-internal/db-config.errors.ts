import { Data } from "effect";
import {
  actionability,
  CliErrorCategory,
  CliErrorKind,
  type CliErrorActionabilityDeclaration,
  CliSuggestionType,
  ErrorActionabilityId,
  statusCodeActionability,
} from "../shared/telemetry/error-actionability.ts";

/** `--db-url` could not be parsed as a Postgres connection string. */
export class DbConfigParseUrlError extends Data.TaggedError("DbConfigParseUrlError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/** The shell libpq `PG*` environment is invalid for a linked connection. */
export class DbConfigLibpqEnvError extends Data.TaggedError("DbConfigLibpqEnvError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/**
 * `supabase/config.toml` exists but could not be read or parsed: the read/decode
 * error aborts the load, rather than silently running against the default local database.
 * A missing file (`os.ErrNotExist` / `PlatformError` reason `"NotFound"`) is not an
 * error — defaults apply.
 */
export class DbConfigLoadError extends Data.TaggedError("DbConfigLoadError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

type PassthroughLoadFailureTag =
  | "ProjectRefReadError"
  | "CliConfigValueError"
  | "CliConfigFlagConflictError";

/** Config-load failures that keep their own tag instead of becoming {@link DbConfigLoadError}. */
export const isPassthroughLoadFailure = <E extends { readonly _tag: string }>(
  error: E,
): error is Extract<E, { readonly _tag: PassthroughLoadFailureTag }> =>
  error._tag === "ProjectRefReadError" ||
  error._tag === "CliConfigValueError" ||
  error._tag === "CliConfigFlagConflictError";

/** Transport failure creating a temporary login role (`V1CreateLoginRole`). */
export class DbConfigLoginRoleNetworkError extends Data.TaggedError(
  "DbConfigLoginRoleNetworkError",
)<{ readonly message: string; readonly decode?: boolean }> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

/** Non-201 status creating a temporary login role (`V1CreateLoginRole`). */
export class DbConfigLoginRoleStatusError extends Data.TaggedError("DbConfigLoginRoleStatusError")<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

/**
 * The Management API could not mint a login role because the project database lacks
 * `supabase_privileged_role` (Postgres `42501`); the dedicated tag isolates these projects in telemetry.
 */
export class DbConfigLoginRoleMissingPrivilegedRoleError extends Data.TaggedError(
  "DbConfigLoginRoleMissingPrivilegedRoleError",
)<{ readonly message: string; readonly suggestion: string; readonly projectRef: string }> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return {
      error_kind: CliErrorKind.ExternalService,
      error_category: CliErrorCategory.ApiStatus,
      has_suggestion: true,
      suggestion_type: CliSuggestionType.SetEnvVar,
    };
  }
}

/** Transport failure listing network bans (`V1ListAllNetworkBans`). */
export class DbConfigListBansNetworkError extends Data.TaggedError("DbConfigListBansNetworkError")<{
  readonly message: string;
  readonly decode?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

/** Non-2xx status listing network bans (`V1ListAllNetworkBans`). */
export class DbConfigListBansStatusError extends Data.TaggedError("DbConfigListBansStatusError")<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

/** Transport failure removing network bans (`V1DeleteNetworkBans`). */
export class DbConfigUnbanNetworkError extends Data.TaggedError("DbConfigUnbanNetworkError")<{
  readonly message: string;
  readonly decode?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return this.decode === true
      ? { ...actionability.apiStatus, fingerprint_suffix: "api_response" }
      : actionability.externalNetwork;
  }
}

/** Non-2xx status removing network bans (`V1DeleteNetworkBans`). */
export class DbConfigUnbanStatusError extends Data.TaggedError("DbConfigUnbanStatusError")<{
  readonly status: number;
  readonly body: string;
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}

/**
 * A project's direct database host is unreachable (IPv6-only) and no connection pooler is
 * configured. The message text is exact: `"IPv6 is not supported on your current network"`.
 */
export class DbConfigIpv6Error extends Data.TaggedError("DbConfigIpv6Error")<{
  readonly message: string;
  readonly suggestion?: string;
  /** `pooler-url` for a project other than the linked one; `link` (the default) otherwise. */
  readonly remedy?: "link" | "pooler-url";
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.remedy === "pooler-url") {
      return { ...actionability.dbConnection, suggestion_type: CliSuggestionType.ProvideFlags };
    }
    // The rendered remediation is "Run supabase link --project-ref <ref> to
    // setup IPv4 connection", so the suggestion is link-shaped even though the
    // category stays db_connection.
    return {
      ...actionability.dbConnection,
      suggestion_type: CliSuggestionType.LinkProject,
      suggested_command: "supabase link",
    };
  }
}

/**
 * No project with the target ref is visible to this account: the Management API answered 404 while
 * looking up its pooler config or minting a temporary login role.
 */
export class DbConfigProjectNotFoundError extends Data.TaggedError("DbConfigProjectNotFoundError")<{
  readonly projectRef: string;
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/**
 * Failed to connect to the linked project as the temporary login role after the pooler refresh
 * backoff was exhausted.
 */
export class DbConfigConnectTempRoleError extends Data.TaggedError("DbConfigConnectTempRoleError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbConnection;
  }
}

/** The temp login role could not connect with network bans listed and no `--yes` to remove them. */
export class LinkedDbNetworkBannedError extends Data.TaggedError("LinkedDbNetworkBannedError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return {
      ...actionability.dbConnection,
      suggestion_type: CliSuggestionType.RunCommand,
      suggested_command: "supabase network-bans remove",
    };
  }
}

/**
 * The configured pooler connection string does not match the linked project ref, or its domain
 * falls outside the active profile (MITM guard).
 */
export class DbConfigPoolerLoginError extends Data.TaggedError("DbConfigPoolerLoginError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbConnection;
  }
}
