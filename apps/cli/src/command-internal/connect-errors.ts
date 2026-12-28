/**
 * Connection-error classification and rendering.
 * Used by the container-level pooler fallback (`db dump --linked`) to decide
 * whether a failed pg_dump/pg container was an IPv6 connectivity failure that
 * warrants retrying through the IPv4 transaction pooler, and by the connection
 * layer to render connect failures with `host=… user=… database=…` detail.
 */

import { isIPv6 } from "node:net";

import { aqua } from "./colors.ts";
import { appendPathWithoutCredentials } from "./append-path-without-credentials.ts";

/**
 * Command-agnostic hint shown when a direct connection fails because the host is IPv6-only,
 * pointing users at the IPv4 transaction pooler via `--remote=<db-url>`.
 */
export function ipv6Suggestion(): string {
  return (
    "Your network does not support IPv6, which is required for direct connections to the database.\n" +
    `Retry with your project's IPv4 transaction pooler connection string via ${aqua("--remote=<db-url>")}.\n` +
    "You can copy it from the dashboard under Connect > Transaction pooler."
  );
}

// An IPv6 address in brackets (dial form) or parens (libpq form). Run against the
// original-case message.
const IPV6_LITERAL_PATTERN = /(?:\[[0-9a-fA-F:]+\]|\([0-9a-fA-F:]+\))/;
// Node's dial-failure shape (`connect ENETUNREACH 2600:…:5432`). The port may be
// followed by whitespace, end-of-string, or a closing paren — the connect-failure
// message renders the driver cause parenthesized (`dial error (…)` form).
const NODE_ENETUNREACH_PATTERN = /\benetunreach\s+([0-9a-fA-F:]+):\d+(?:[\s)]|$)/i;

/**
 * Lower-cases the message and matches the getaddrinfo/dial failures that mean the host is
 * IPv6-only and unreachable from this environment. "no route to host" and "cannot assign
 * requested address" only count when an IPv6 literal is present (otherwise ambiguous).
 */
export function isIPv6ConnectivityError(message: string): boolean {
  const lower = message.toLowerCase();
  if (lower.includes("address family for hostname not supported")) return true;
  if (lower.includes("no address associated with hostname")) return true;
  if (lower.includes("network is unreachable")) return true;
  const nodeEnetunreachMatch = NODE_ENETUNREACH_PATTERN.exec(message);
  if (nodeEnetunreachMatch?.[1] !== undefined) return isIPv6(nodeEnetunreachMatch[1]);
  if (lower.includes("no route to host") || lower.includes("cannot assign requested address")) {
    return IPV6_LITERAL_PATTERN.test(message);
  }
  return false;
}

/**
 * Hint shown when a connection fails on password authentication, pointing users at the
 * `SUPABASE_DB_PASSWORD` env var.
 */
export const SUGGEST_ENV_VAR =
  "Connect to your database by setting the env var correctly: SUPABASE_DB_PASSWORD";

/**
 * Hint shown when the server certificate does not verify against the CA the connection trusts,
 * which on a hosted project is the bundled Supabase CA unless the user chose a trust setting.
 */
export const SUGGEST_CA_VERIFICATION =
  "The server certificate did not verify against the trusted CA (the bundled Supabase CA on a hosted project). Behind a TLS-inspecting proxy, set PGSSLROOTCERT to a CA bundle that trusts it, or set PGSSLMODE=require to skip certificate verification.";

/** The suggestion for a `pg_dump` that exited non-zero, classified from its stderr. */
export function pgDumpFailureSuggestion(stderr: string): string | undefined {
  if (isIPv6ConnectivityError(stderr)) return ipv6Suggestion();
  if (stderr.includes("certificate verify failed")) return SUGGEST_CA_VERIFICATION;
  return undefined;
}

/**
 * Shown instead of the remote-only "Network Restrictions" hint when `ctx.isLocal` is true — a
 * refused `--local` connection (Docker/Postgres not running) needs a different fix than an
 * actual network-restricted remote connection. See `connectSuggestion`.
 */
export const SUGGEST_LOCAL_STACK = "Make sure Docker is running, then run: supabase start";

export const SUGGEST_LINKED_PROJECT = "To use the linked project instead, pass --remote.";

export function localStackSuggestion(linkedCheckout: boolean | undefined): string {
  return linkedCheckout === true
    ? `${SUGGEST_LOCAL_STACK}\n${SUGGEST_LINKED_PROJECT}`
    : SUGGEST_LOCAL_STACK;
}

/**
 * Names the project root the command resolved, so a caller that ran from elsewhere (a subfolder,
 * another worktree) knows which project's stack to start. `stackFlags` is `selectedStackFlags`
 * (empty, or a leading-space selector) and keeps the command on a stack `--stack` selected.
 */
export const startLocalStackSuggestion = (projectRoot: string, stackFlags = ""): string =>
  `Run \`supabase start${stackFlags}\` in ${projectRoot}.`;

/**
 * For a project stack that is only partly up (its database down while another service runs or is
 * set to wake): `supabase start` refuses that state until the stack is stopped.
 */
export const restartLocalStackSuggestion = (projectRoot: string): string =>
  `Run \`supabase stop\`, then \`supabase start\` in ${projectRoot}.`;

/** {@link SUGGEST_LINKED_PROJECT} for a run that passed `--stack`, which `--remote` cannot join. */
const SUGGEST_LINKED_PROJECT_WITHOUT_STACK =
  "To use the linked project instead, drop --stack and pass --remote.";

/**
 * Adds {@link SUGGEST_LINKED_PROJECT} to a local-stack failure's suggestion. Only for a linked
 * checkout, and only on commands whose `--remote` reaches the linked project. `stackFlagPassed`
 * swaps in {@link SUGGEST_LINKED_PROJECT_WITHOUT_STACK}, since `--stack` conflicts with `--remote`.
 */
export const appendLinkedProjectSuggestion = (
  suggestion: string | undefined,
  stackFlagPassed = false,
): string => {
  const linked = stackFlagPassed ? SUGGEST_LINKED_PROJECT_WITHOUT_STACK : SUGGEST_LINKED_PROJECT;
  return suggestion === undefined ? linked : `${suggestion}\n${linked}`;
};

export const SUGGEST_NETWORK_RESTRICTIONS =
  "Make sure your local IP is allowed in Network Restrictions and Network Bans.";

/**
 * Remote-only "Network Restrictions" hint, shown for a connection refused or blocked by IP
 * allow-listing. Shared by both the always-remote `Address not in tenant allow_list` branch
 * and the non-local `ECONNREFUSED`/`connection refused` branch in `connectSuggestion`.
 */
export function suggestNetworkRestrictions(dashboardUrl: string): string {
  return `${SUGGEST_NETWORK_RESTRICTIONS}\n${appendPathWithoutCredentials(dashboardUrl, "project/_/database/settings")}`;
}

/** Context the connect-suggestion needs but cannot derive from the error alone. */
export interface ConnectSuggestionContext {
  /** Active profile's dashboard URL. */
  readonly dashboardUrl: string;
  /** Active profile name. */
  readonly profileName: string;
  /** Whether the checkout is linked, so a local failure can point at `--remote`. */
  readonly linkedCheckout?: boolean;
}

/**
 * Flattens an error's `cause` chain into a single searchable string of every nested `message`
 * and `code`. The `@effect/sql` `SqlError` wraps the node-postgres/node `net` driver error on
 * its `cause`; a multi-address dial wraps an `AggregateError` whose `errors[]` carry the
 * per-IP `ECONNREFUSED`/`ENETUNREACH` system errors — an aggregate node contributes nothing
 * itself and only its last child is visited, since each attempt overwrites the previous error
 * so only the last one survives. The parent's own fields are skipped:
 * node's `aggregateErrors` copies `errors[0].code` onto the aggregate itself (`lib/internal/
 * errors.js`, Bun matches), so reading them would blame an abandoned first attempt.
 */
function collectConnectErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 8 || typeof node !== "object" || node === null || seen.has(node)) return;
    seen.add(node);
    const errors = Reflect.get(node, "errors");
    if (Array.isArray(errors) && errors.length > 0) {
      visit(errors[errors.length - 1], depth + 1);
      return;
    }
    const message = Reflect.get(node, "message");
    if (typeof message === "string") parts.push(message);
    const code = Reflect.get(node, "code");
    if (typeof code === "string") parts.push(code);
    visit(Reflect.get(node, "cause"), depth + 1);
  };
  visit(error, 0);
  return parts.join("\n");
}

/**
 * The connection identity embedded in the established connect-failure text: the config-level
 * (primary) host, user, and database — never the password.
 */
export interface ConnectFailureTarget {
  readonly host: string;
  readonly user: string;
  readonly database: string;
}

/**
 * Walks to the deepest underlying driver error: unwraps `cause` chains (the `@effect/sql`
 * `SqlError` exposes its `ConnectionError` reason as `cause`, and the reason exposes the
 * node-postgres error the same way) and descends into the last entry of an `AggregateError`'s
 * `errors[]` — the last attempt's error is the one surfaced.
 */
function deepestConnectCause(error: unknown): unknown {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8; depth++) {
    if (typeof current !== "object" || current === null || seen.has(current)) break;
    seen.add(current);
    const errors = Reflect.get(current, "errors");
    if (Array.isArray(errors) && errors.length > 0) {
      current = errors[errors.length - 1];
      continue;
    }
    const cause = Reflect.get(current, "cause");
    if (typeof cause !== "object" || cause === null) break;
    current = cause;
  }
  return current;
}

// Node/Bun errno codes raised while dialing the server, rendered as
// `dial error (…)`.
const DIAL_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
]);
// Connect-timeout failures that carry no errno `code`, matched by their exact
// driver text: node-postgres' client connect timeout (`pg/lib/client.js`), its
// pool acquire timeout (`pg/lib/pool.js`), and this layer's own probe timeout
// (`acquireProbedPool`). All three correspond to a connect-timeout firing.
const CONNECT_TIMEOUT_MESSAGES = new Set([
  "Connection timed out",
  "timeout expired",
  "timeout exceeded when trying to connect",
]);

/**
 * Whether a connect failure is a dial-level error — refused, timed out, or unreachable —
 * rather than a server, auth, TLS, or config error. Sets `DbConnectError.retryable`, which
 * the fresh-db bootstrap's connect retry keys off (`db-setup.ts`).
 */
export function isDialFailure(error: unknown): boolean {
  const cause = deepestConnectCause(error);
  if (hasStringCode(cause) && DIAL_ERROR_CODES.has(cause.code)) return true;
  const message = typeof cause === "object" && cause !== null ? Reflect.get(cause, "message") : "";
  return typeof message === "string" && CONNECT_TIMEOUT_MESSAGES.has(message);
}
// The complete documented Node/OpenSSL X509 certificate-verification code
// family (Node tls docs "X509 certificate error codes", OpenSSL's
// `X509_verify_cert_error` set), complemented by node's ERR_TLS_*/ERR_SSL_*
// prefixes at the use site. Any TLS-phase failure renders as `tls error (…)`, but node exposes no
// phase marker, so the full code family is the proxy. These strings are unique
// to TLS-layer verification: server SQLSTATEs and dial/DNS `E…` errnos are
// classified by earlier branches.
const TLS_ERROR_CODES = new Set([
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_CRL",
  "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
  "UNABLE_TO_DECRYPT_CRL_SIGNATURE",
  "UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
  "CERT_SIGNATURE_FAILURE",
  "CRL_SIGNATURE_FAILURE",
  "CERT_NOT_YET_VALID",
  "CERT_HAS_EXPIRED",
  "CRL_NOT_YET_VALID",
  "CRL_HAS_EXPIRED",
  "ERROR_IN_CERT_NOT_BEFORE_FIELD",
  "ERROR_IN_CERT_NOT_AFTER_FIELD",
  "ERROR_IN_CRL_LAST_UPDATE_FIELD",
  "ERROR_IN_CRL_NEXT_UPDATE_FIELD",
  "OUT_OF_MEM",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_CHAIN_TOO_LONG",
  "CERT_REVOKED",
  "INVALID_CA",
  "PATH_LENGTH_EXCEEDED",
  "INVALID_PURPOSE",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "HOSTNAME_MISMATCH",
]);

const CERT_VERIFICATION_CODES: ReadonlySet<string> = new Set([
  ...[...TLS_ERROR_CODES].filter((code) => code !== "OUT_OF_MEM"),
  // Node and Bun's `checkServerIdentity` failure, which `verify-full` raises on a hostname mismatch.
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Whether the remote pooler rejected the caller's IP for project network restrictions. Only
 * the allow-list changing can fix it, so it sets `DbConnectError.networkRestricted`, which the
 * temp-role probe keys off to stop retrying.
 */
export function isNetworkRestrictionFailure(error: unknown): boolean {
  return collectConnectErrorText(error).includes("Address not in tenant allow_list");
}

/**
 * Whether a connect failure is an X509 certificate-verification rejection. It is deterministic:
 * the same server certificate fails the same way on every attempt. Sets
 * `DbConnectError.certificateRejected`, which the temp-role probe keys off to stop retrying.
 */
export function isCertificateVerificationFailure(error: unknown): boolean {
  const cause = deepestConnectCause(error);
  return hasStringCode(cause) && CERT_VERIFICATION_CODES.has(cause.code);
}
// node-postgres' own message when the server answers `N` to SSLRequest
// (`pg/lib/connection.js`); rendered as `tls error (server refused TLS connection)`.
const SERVER_REFUSED_SSL = "The server does not support SSL connections";
// Node/Bun's TLS-socket message when the server accepts SSLRequest but closes
// the socket before the handshake completes (node `lib/_tls_wrap.js`
// `onConnectEnd`; Bun emits the same text for both FIN and RST). Phase-specific
// by construction — only ever raised pre-secure-connection — so it maps to
// the TLS stage (`tls error (…)`). Its code is
// ECONNRESET, absent from DIAL_ERROR_CODES: a raw
// post-handshake `read ECONNRESET` is not phase-specific and stays verbatim.
const TLS_DISCONNECT_MESSAGE =
  "Client network socket disconnected before secure TLS connection was established";
// node-postgres' message when the server answers the SSLRequest with anything but `S`/`N`.
const SSL_NEGOTIATION_ERROR = "There was an error establishing an SSL connection";
// Handshake failures that carry no TLS-specific code: Node's `EPROTO` for a malformed TLS record,
// and Bun's `ERR_SOCKET_CLOSED` when the server hangs up after accepting the SSLRequest.
const TLS_HANDSHAKE_ERRNOS = new Set(["EPROTO", "ERR_SOCKET_CLOSED"]);

const isTlsStageCause = (text: unknown, code: unknown): boolean =>
  text === SERVER_REFUSED_SSL ||
  text === TLS_DISCONNECT_MESSAGE ||
  (typeof code === "string" &&
    (TLS_ERROR_CODES.has(code) || code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL")));

/**
 * Whether a connect failure came from negotiating TLS (the server declined or botched the
 * SSLRequest, or the handshake failed) rather than from dialing, authenticating, or a server
 * error. The `sslmode=prefer` plaintext fallback retries on these.
 */
export function isTlsNegotiationFailure(error: unknown): boolean {
  const cause = deepestConnectCause(error);
  if (typeof cause !== "object" || cause === null) return false;
  const message = Reflect.get(cause, "message");
  const code = Reflect.get(cause, "code");
  return (
    isTlsStageCause(message, code) ||
    message === SSL_NEGOTIATION_ERROR ||
    (typeof code === "string" && TLS_HANDSHAKE_ERRNOS.has(code))
  );
}

// A Postgres SQLSTATE is exactly five uppercase alphanumerics. Combined with the
// `severity` field this identifies a node-postgres `DatabaseError` (a server
// ErrorResponse), never a node system error (whose codes are longer `E…` names).
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

/**
 * Whether a driver error `code` is a Postgres SQLSTATE (a server ErrorResponse)
 * rather than a node system errno (`ECONNRESET`, …). Shared by the connect-cause
 * renderer below and the driver layer's exec-error mapping, which both need to
 * distinguish server errors from socket/driver failures.
 */
export const isSqlState = (code: string): boolean => SQLSTATE_PATTERN.test(code);

/**
 * Render the underlying driver failure by stage (`server error` / `hostname resolving error` /
 * `dial error` / `tls error`, each with the cause parenthesized).
 * A server ErrorResponse renders as `Severity: Message (SQLSTATE Code)`;
 * for the other stages the parenthesized text is the node driver's own message
 * (e.g. `connect ECONNREFUSED 1.2.3.4:5432`). An unrecognized cause
 * (e.g. node-postgres' `Connection terminated unexpectedly`) is rendered verbatim rather
 * than guessing a stage.
 *
 * Known stage-label caveat: node-postgres does not expose the auth phase, so a wrong password
 * over SCRAM arrives mid-SASL and renders as `server error (…)` with the same inner server-error
 * text a SASL-stage label would carry. The suggestion classifier keys off the inner text, so
 * the `SUPABASE_DB_PASSWORD` hint fires identically either way.
 */
function connectCauseDetail(cause: unknown): string {
  if (typeof cause !== "object" || cause === null) return String(cause);
  const message = Reflect.get(cause, "message");
  const code = Reflect.get(cause, "code");
  const severity = Reflect.get(cause, "severity");
  const syscall = Reflect.get(cause, "syscall");
  const text =
    typeof message === "string" && message.length > 0
      ? message
      : typeof code === "string"
        ? code
        : String(cause);
  if (typeof severity === "string" && typeof code === "string" && isSqlState(code)) {
    return `server error (${severity}: ${text} (SQLSTATE ${code}))`;
  }
  if (syscall === "getaddrinfo" || code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `hostname resolving error (${text})`;
  }
  if (syscall === "connect" || (typeof code === "string" && DIAL_ERROR_CODES.has(code))) {
    return `dial error (${text})`;
  }
  if (isTlsStageCause(text, code)) {
    return `tls error (${text})`;
  }
  return text;
}

/**
 * The inner text of the `failed to connect to postgres: <cause>` wrap:
 * `` failed to connect to `host=… user=… database=…`: <staged driver cause> ``.
 * Callers pass the connection config (its identity is embedded in the message)
 * and the raw failure — either the `@effect/sql` `SqlError`
 * from the pooled connect probe or the bare node-postgres error from the raw
 * client, both unwrapped by {@link deepestConnectCause}.
 */
export function connectFailureMessage(target: ConnectFailureTarget, error: unknown): string {
  const detail = connectCauseDetail(deepestConnectCause(error));
  return `failed to connect to \`host=${target.host} user=${target.user} database=${target.database}\`: ${detail}`;
}

// Dial errno codes that mean the target address itself is unreachable. Combined with an IPv6
// `address` they correspond to the textual checks in {@link isIPv6ConnectivityError}:
// ENETUNREACH → "network is unreachable", EHOSTUNREACH → "no route to host", EADDRNOTAVAIL →
// "cannot assign requested address".
const IPV6_DIAL_CODES = new Set(["ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL"]);

/**
 * Whether the error chain holds a node dial failure whose `code` and `address` fields identify
 * an unreachable IPv6 target: the structured complement to {@link isIPv6ConnectivityError}, and
 * narrower than `isIPv6ConnectivityErrorCause` since a DNS miss (`ENOTFOUND`) is never IPv6.
 * Descends into an `AggregateError`'s last child only, at most 8 levels deep.
 */
function hasIPv6DialCause(error: unknown, depth = 0): boolean {
  if (depth > 8 || typeof error !== "object" || error === null) return false;
  const code = Reflect.get(error, "code");
  const address = Reflect.get(error, "address");
  if (
    typeof code === "string" &&
    IPV6_DIAL_CODES.has(code) &&
    typeof address === "string" &&
    isIPv6(address)
  ) {
    return true;
  }
  const errors = Reflect.get(error, "errors");
  if (Array.isArray(errors) && errors.length > 0) {
    return hasIPv6DialCause(errors[errors.length - 1], depth + 1);
  }
  return hasIPv6DialCause(Reflect.get(error, "cause"), depth + 1);
}

/**
 * Maps a Postgres connect failure to an actionable hint that replaces the generic "Try
 * rerunning the command with --debug" suggestion, by matching the node-postgres/node `net`
 * driver text and codes (e.g. `ECONNREFUSED` for a refused connection) gathered from the
 * `SqlError` cause/aggregate chain. Returns `undefined` when no specific suggestion applies.
 *
 * The rendered message ({@link connectFailureMessage}) and this classifier inspect the same
 * surfaced attempt: only the last attempt's error survives, so the
 * collectors above descend into only the last aggregate child too — the displayed cause and
 * the suggestion can never disagree.
 */
export function connectSuggestion(
  error: unknown,
  ctx: ConnectSuggestionContext & { readonly isLocal: boolean },
): string | undefined {
  const text = collectConnectErrorText(error);
  // "Address not in tenant allow_list" only ever comes from the remote pooler rejecting the
  // caller's IP, so it always means network restrictions.
  if (isNetworkRestrictionFailure(error)) {
    return suggestNetworkRestrictions(ctx.dashboardUrl);
  }
  // Don't send the user to the dashboard's Network Restrictions page for a --local connection.
  if (text.includes("ECONNREFUSED") || text.includes("connection refused")) {
    return ctx.isLocal
      ? localStackSuggestion(ctx.linkedCheckout)
      : suggestNetworkRestrictions(ctx.dashboardUrl);
  }
  if (isCertificateVerificationFailure(error)) return SUGGEST_CA_VERIFICATION;
  if (
    text.includes("SCRAM exchange: Wrong password") ||
    text.includes("failed SASL auth") ||
    text.includes("password authentication failed")
  ) {
    return SUGGEST_ENV_VAR;
  }
  // Reached when plaintext is not an allowed fallback (`sslmode=require` or stricter), so the
  // caller must opt into plaintext explicitly.
  if (text.includes(SERVER_REFUSED_SSL) || text.includes("server refused TLS connection")) {
    return "This server does not accept TLS. Set `sslmode=disable` on the connection string to connect in plaintext.";
  }
  // Node system errors carry the dialed address as a structured field instead of libpq's
  // parenthesized literal, so also consult the errno + `address` classifier.
  if (isIPv6ConnectivityError(text) || hasIPv6DialCause(error)) {
    return ipv6Suggestion();
  }
  // node's "no route to host" is `connect EHOSTUNREACH <ip>:<port>`; an IPv6 EHOSTUNREACH was
  // already captured by the IPv6 branch above, so this only fires for the IPv4 remainder.
  if (
    text.includes("no route to host") ||
    text.includes("EHOSTUNREACH") ||
    text.includes("Tenant or user not found")
  ) {
    return `Make sure your project exists on profile: ${ctx.profileName}`;
  }
  return undefined;
}

function hasStringCode(error: unknown): error is {
  readonly code: string;
  readonly address?: unknown;
} {
  return (
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
  );
}

/**
 * Classifies Node socket/getaddrinfo causes that carry errno-style `code` fields.
 * `ENOTFOUND` is intentionally broader than {@link isIPv6ConnectivityError} (it can include
 * typo'd hosts); callers must combine this with a direct `db.<ref>` host gate. Used by the
 * container-level pooler fallback (`gen types`/`db dump`); the connect-suggestion path uses
 * the narrower `hasIPv6DialCause` instead, which must not treat a DNS miss as IPv6.
 */
export function isIPv6ConnectivityErrorCause(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.some((cause) => isIPv6ConnectivityErrorCause(cause));
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    error.cause !== undefined &&
    isIPv6ConnectivityErrorCause(error.cause)
  ) {
    return true;
  }

  if (hasStringCode(error)) {
    switch (error.code) {
      case "ENETUNREACH":
      case "ENOTFOUND":
        return true;
      case "EHOSTUNREACH":
      case "EADDRNOTAVAIL":
        return typeof error.address === "string" && isIPv6(error.address);
      case "ECONNREFUSED":
      case "ENOENT":
      case "ETIMEDOUT":
        return false;
      default:
        break;
    }
  }

  return isIPv6ConnectivityError(error instanceof Error ? error.message : String(error));
}

/**
 * Fresh hosted projects can briefly fail DNS resolution, reset the pooler handshake, report
 * `cannot_connect_now`, or fail pooler tenant lookup. Only the bootstrap connect retry reads this.
 */
export function isProjectNotReadyConnectError(error: unknown): boolean {
  const cause = deepestConnectCause(error);
  return (
    (hasStringCode(cause) &&
      (cause.code === "ENOTFOUND" ||
        cause.code === "EAI_AGAIN" ||
        cause.code === "ECONNRESET" ||
        cause.code === "57P03")) ||
    collectConnectErrorText(error).includes("Tenant or user not found")
  );
}
