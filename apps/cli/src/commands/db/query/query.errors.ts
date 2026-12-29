import { Data } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
  statusCodeActionability,
} from "../../../shared/telemetry/error-actionability.ts";

/**
 * No SQL was provided by any source; message text
 * (`"no SQL query provided. Pass SQL as an argument, via --file, or pipe to
 * stdin"`) is an established output contract.
 */
export class DbQueryNoSqlError extends Data.TaggedError("DbQueryNoSqlError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/** `--file` was given together with positional SQL, so one of them would be silently ignored. */
export class DbQuerySqlSourceConflictError extends Data.TaggedError(
  "DbQuerySqlSourceConflictError",
)<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** Stdin was piped but empty; message text (`"no SQL provided via stdin"`) is an established output contract. */
export class DbQueryNoStdinSqlError extends Data.TaggedError("DbQueryNoStdinSqlError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/** `--file` could not be read; message text (`"failed to read SQL file: " + err`) is an established output contract. */
export class DbQueryReadFileError extends Data.TaggedError("DbQueryReadFileError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.provideFlags;
  }
}

/**
 * `--linked` was used without an access token; message text and the
 * `Run supabase login first.` suggestion are an established output contract.
 */
export class DbQueryLoginRequiredError extends Data.TaggedError("DbQueryLoginRequiredError")<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.authLogin;
  }
}

/** `--read-only` was combined with SQL that is not a plain read statement. */
export class DbQueryReadOnlyStatementError extends Data.TaggedError(
  "DbQueryReadOnlyStatementError",
)<{
  readonly message: string;
  readonly suggestion: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** Query execution failed; message text (`"failed to execute query: " + err`) is an established output contract. */
export class DbQueryExecError extends Data.TaggedError("DbQueryExecError")<{
  readonly message: string;
  /**
   * Set when this failure came from the linked path's HTTP transport
   * (`httpClient.execute`/body read against `/v1/projects/{ref}/database/query`)
   * rather than the user's SQL failing to execute.
   */
  readonly transport?: boolean;
  /** Postgres SQLSTATE (e.g. `42P01`), set when the server rejected the statement. */
  readonly sqlState?: string;
  /** Postgres `Detail` field, when the server reports one. */
  readonly detail?: string;
  /** 1-based character index of the error in the statement, when the server reports one. */
  readonly position?: number;
  /** Postgres `Hint` field, when the server reports one. */
  readonly hint?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.transport === true) {
      return { ...actionability.externalNetwork, fingerprint_suffix: "network" };
    }
    // The user's own SQL failed — same bucket as every sibling exec error.
    return actionability.dbFinding;
  }
}

/**
 * The linked Management API returned a non-201 status; message text
 * (`"unexpected status <status>: <body>"`) is an established output contract.
 */
export class DbQueryUnexpectedStatusError extends Data.TaggedError("DbQueryUnexpectedStatusError")<{
  readonly status: number;
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    // The endpoint executes the user's SQL: a 400 is the remote twin of the
    // local DbQueryExecError (syntax/constraint failures in user SQL).
    if (this.status === 400) {
      return { ...actionability.dbFinding, fingerprint_suffix: "query" };
    }
    return statusCodeActionability(this.status, { notFoundIsInvalidInput: true });
  }
}
