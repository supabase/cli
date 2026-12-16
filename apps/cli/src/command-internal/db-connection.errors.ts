import { Data } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/**
 * Opening a Postgres connection failed. `suggestion` carries actionable follow-up text when the
 * connect path sets one.
 */
export class DbConnectError extends Data.TaggedError("DbConnectError")<{
  readonly message: string;
  readonly suggestion?: string;
  /**
   * True when the failure was dial-level rather than a server, auth, or config error; the
   * fresh-db bootstrap's connect retry keys off this field.
   */
  readonly retryable?: boolean;
  /** Transient hosted-project readiness failures; bootstrap may retry connecting only. */
  readonly projectNotReady?: boolean;
  /**
   * True when the server certificate failed verification; the temp-role probe keys off this
   * field to fail fast, since no retry can change the certificate.
   */
  readonly certificateRejected?: boolean;
  /**
   * True when the pooler rejected the caller's IP for project network restrictions; the
   * temp-role probe keys off this field to fail fast, since no retry can change the allow list.
   */
  readonly networkRestricted?: boolean;
  /**
   * True when the failure is an IPv6 dial failure that an IPv4 pooler retry can recover;
   * `gen types`' pooler fallback keys off this field.
   */
  readonly ipv6Unreachable?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbConnection;
  }
}

/**
 * Executing a SQL statement against an open connection failed.
 */
export class DbExecError extends Data.TaggedError("DbExecError")<{
  readonly message: string;
  /**
   * Number of statements completed before an `execBatch` failure. This may equal
   * the batch length for a deferred Sync failure. Absent for `exec`/`query`.
   */
  readonly statementIndex?: number;
  /**
   * Postgres SQLSTATE (e.g. `42P01` undefined_table), extracted from the driver error's `cause`
   * chain when present. Lets callers match on error code instead of fuzzy message matching — e.g.
   * suppressing only a missing migration-history table, not an undefined column.
   */
  readonly code?: string;
  /**
   * Postgres `Detail` field of a server error response. Only set when the server reports one;
   * the migration-apply error context renders it on its own line.
   */
  readonly detail?: string;
  /**
   * Postgres error cursor of a server error response: a 1-based index into the failing
   * statement, present only when the server reports one > 0. The migration-apply error context
   * renders a `^` caret under it.
   */
  readonly position?: number;
  /**
   * Postgres `Hint` field of a server error response. Translated with the server locale, but
   * setting names inside it stay in English.
   */
  readonly hint?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbFinding;
  }
}

/**
 * A server-side `COPY (...) TO STDOUT` stream failed. The report handler maps a later
 * file-write failure to its own separate error, since bytes are collected before the output
 * file is opened: a failed query writes no file, and a same-day re-run leaves the previous
 * run's CSV for that query in place.
 */
export class DbCopyError extends Data.TaggedError("DbCopyError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbFinding;
  }
}
