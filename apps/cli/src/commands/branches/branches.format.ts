import type {
  ApiKeyResponse_Output,
  BranchResponse_Output,
  SupavisorConfigResponse_Output,
  V1GetABranchConfigOutput,
} from "@supabase/api/effect";
import { Result } from "effect";

import { renderGlamourTable } from "../../output/glamour-table.ts";
import { apiKeysToEnv } from "../../command-internal/api-keys.format.ts";
import { formatTimestamp } from "../../command-internal/timestamp.format.ts";
import { outcomeLine } from "../../shared/output/gutter.ts";
import { byLook } from "../../shared/output/look.ts";

const LIST_HEADERS = [
  { piped: "ID", terminal: "ID", kind: "id" },
  { piped: "NAME", terminal: "Name", kind: "primary" },
  "DEFAULT",
  { piped: "GIT BRANCH", terminal: "Git Branch", kind: "meta" },
  "WITH DATA",
  { piped: "STATUS", terminal: "Status", kind: "status" },
  { piped: "CREATED AT (UTC)", terminal: "Created At (UTC)", kind: "meta" },
  { piped: "UPDATED AT (UTC)", terminal: "Updated At (UTC)", kind: "meta" },
] as const;

const GET_HEADERS = [
  "HOST",
  "PORT",
  "USER",
  "PASSWORD",
  "JWT SECRET",
  "POSTGRES VERSION",
  "STATUS",
] as const;

type Branch = typeof BranchResponse_Output.Type;

/**
 * Renders the `branches list` table. Cell values pass through raw (including any literal `|` in
 * the name or git branch); `renderGlamourTable` lays out cells directly rather than through a
 * markdown/glamour escape roundtrip.
 *
 * `activeRef`, when given, renders the matching row's NAME cell as `<name> (active)` — the
 * pretty table only, never the `-o json|yaml|toml`/`--output-format json|stream-json` payloads.
 */
export function renderBranchesListTable(
  branches: ReadonlyArray<Branch>,
  activeRef?: string,
): string {
  const rows = branches.map((b) => [
    b.project_ref,
    b.project_ref === activeRef ? `${b.name} (active)` : b.name,
    b.is_default ? "true" : "false",
    b.git_branch ?? " ",
    b.with_data ? "true" : "false",
    b.status,
    formatTimestamp(b.created_at),
    formatTimestamp(b.updated_at),
  ]);
  return renderGlamourTable(LIST_HEADERS, rows, process.stdout, "No preview branches");
}

/**
 * Pretty-table render: one row with 7 columns. `db_user`/`db_pass`/`jwt_secret` render as
 * `******` when the API returns null.
 */
export function renderBranchGetTable(detail: typeof V1GetABranchConfigOutput.Type): string {
  const rows = [
    [
      detail.db_host,
      String(detail.db_port),
      detail.db_user ?? "******",
      detail.db_pass ?? "******",
      detail.jwt_secret ?? "******",
      detail.postgres_version,
      detail.status,
    ],
  ];
  return renderGlamourTable(GET_HEADERS, rows);
}

// Standard-env projection for `branches get` non-pretty modes.

const POOLER_PASSWORD_PLACEHOLDER = "[YOUR-PASSWORD]";

interface PoolerParts {
  readonly user: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly runtimeParams: Readonly<Record<string, string>>;
}

/**
 * Removes the `[YOUR-PASSWORD]` placeholder before parsing host/port/user, since it isn't valid
 * URL syntax. On failure, returns a structured error description, never the raw connection
 * string, since that would leak the pooler username, host, and port into stderr logs. Doesn't
 * enforce the profile-domain or tenant-ref guards used by `poolerConfigFromConnectionString`.
 */
export function parsePoolerConnectionString(
  connString: string,
): Result.Result<PoolerParts, string> {
  const sanitized = connString.replaceAll(POOLER_PASSWORD_PLACEHOLDER, "");
  let url: URL;
  try {
    url = new URL(sanitized);
  } catch {
    // Node's URL constructor embeds the input in its error message; return a stable
    // description with no input fragments so the warning line never leaks the pooler URL.
    return Result.fail("invalid URL");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    return Result.fail(`unexpected scheme ${url.protocol}`);
  }
  const port = Number.parseInt(url.port || "5432", 10);
  if (Number.isNaN(port)) {
    return Result.fail(`invalid port ${url.port}`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, "") || "postgres");
  const runtimeParams: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    runtimeParams[key] = value;
  });
  return Result.succeed({
    user: decodeURIComponent(url.username),
    host: url.hostname,
    port,
    database,
    runtimeParams,
  });
}

interface PgConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly runtimeParams?: Readonly<Record<string, string>>;
}

/**
 * Renders:
 *
 *   postgresql://<urlencode(user):urlencode(pass)>@<host>:<port>/<pathEscape(db)>?connect_timeout=10[&k=urlencode(v)]
 *
 * IPv6 hosts are wrapped in square brackets; `connect_timeout` defaults to 10.
 */
export function toPostgresUrl(config: PgConfig, connectTimeoutSeconds: number = 10): string {
  const params = new URLSearchParams();
  params.set("connect_timeout", String(connectTimeoutSeconds));
  for (const [k, v] of Object.entries(config.runtimeParams ?? {})) {
    params.append(k, v);
  }
  let host = config.host;
  // IPv6 detection: contains `:` and isn't already bracketed.
  if (host.includes(":") && !host.startsWith("[")) {
    host = `[${host}]`;
  }
  return (
    `postgresql://${encodeURIComponent(config.user)}:${encodeURIComponent(config.password)}` +
    `@${host}:${config.port}/${encodeURIComponent(config.database)}?${params.toString()}`
  );
}

type ApiKey = typeof ApiKeyResponse_Output.Type;
type Pooler = typeof SupavisorConfigResponse_Output.Type;
type Detail = typeof V1GetABranchConfigOutput.Type;

export interface StandardEnvsResult {
  readonly envs: Record<string, string>;
  /** Set when the pooler URL failed to parse, so the caller can print the established WARNING line. */
  readonly poolerWarning?: string;
}

/**
 * Standard-env projection:
 *
 *   - `POSTGRES_URL`: pooled URL on success, falls back to the direct URL with
 *     a stderr warning on parse failure.
 *   - `POSTGRES_URL_NON_POOLING`: direct URL.
 *   - `SUPABASE_URL`: `https://<projectRef>.<projectHost>`.
 *   - `SUPABASE_JWT_SECRET`: the unmasked secret (which has already been
 *     `******`-substituted upstream if the API returned null).
 *   - `SUPABASE_<NAME>_KEY`: from `apiKeysToEnv`.
 */
export function toStandardEnvs(
  detail: Detail,
  pooler: Pooler,
  keys: ReadonlyArray<ApiKey>,
  projectHost: string,
): StandardEnvsResult {
  const direct: PgConfig = {
    host: detail.db_host,
    port: detail.db_port,
    user: detail.db_user ?? "******",
    password: detail.db_pass ?? "******",
    database: "postgres",
  };

  let poolerWarning: string | undefined;
  let pooled: PgConfig = direct;
  const parsed = parsePoolerConnectionString(pooler.connection_string);
  if (Result.isFailure(parsed)) {
    poolerWarning = `failed to parse pooler URL: ${parsed.failure}`;
  } else {
    pooled = {
      host: parsed.success.host,
      port: parsed.success.port,
      user: parsed.success.user,
      password: direct.password,
      database: parsed.success.database,
      runtimeParams: parsed.success.runtimeParams,
    };
  }

  const envs: Record<string, string> = {
    ...apiKeysToEnv(keys),
    POSTGRES_URL: toPostgresUrl(pooled),
    POSTGRES_URL_NON_POOLING: toPostgresUrl(direct),
    SUPABASE_URL: `https://${detail.ref}.${projectHost}`,
    SUPABASE_JWT_SECRET: detail.jwt_secret ?? "******",
  };

  return poolerWarning === undefined ? { envs } : { envs, poolerWarning };
}

const DETAIL_HEADERS = [
  { piped: "ID", terminal: "ID", kind: "id" },
  { piped: "GIT BRANCH", terminal: "Git Branch", kind: "plain" },
  { piped: "STATUS", terminal: "Status", kind: "status" },
] as const;

/**
 * A created or updated branch: today's one-row list table, or in the next look only the rows that
 * say something new. Default shows only when it is true, since a preview branch never is.
 */
export function renderBranchDetails(branch: Branch): string {
  const headers = branch.is_default
    ? [...DETAIL_HEADERS, { piped: "DEFAULT", terminal: "Default", kind: "plain" } as const]
    : DETAIL_HEADERS;
  const row = [
    branch.project_ref,
    branch.git_branch ?? "",
    branch.status,
    ...(branch.is_default ? ["Yes"] : []),
  ];
  return byLook(
    {
      current: renderBranchesListTable([branch]),
      next: renderGlamourTable(headers, [row], process.stdout),
    },
    process.stdout,
  );
}

/** The line above a created branch's table. */
export const createdBranchLine = (name: string): string =>
  byLook(
    { current: "Created preview branch:\n", next: outcomeLine(`Created preview branch ${name}`) },
    process.stdout,
  );

/** The line above an updated branch's table. */
export const updatedBranchLine = (name: string): string =>
  byLook({
    current: "Updated preview branch:\n",
    next: outcomeLine(`Updated preview branch ${name}`, process.stderr),
  });

/** The result of deleting a branch: its ref today, the name the person typed in the next look. */
export const deletedBranchLine = (branch: {
  readonly input: string;
  readonly ref: string;
}): string =>
  byLook({
    current: `Deleted preview branch: ${branch.ref}`,
    next: outcomeLine(`Deleted preview branch ${branch.input}`, process.stderr).trimEnd(),
  });
