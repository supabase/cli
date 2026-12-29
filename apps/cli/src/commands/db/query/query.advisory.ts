import { Option } from "effect";

import {
  ADVISORY_EXCLUDED_SCHEMA_PATTERNS,
  sqlTextArray,
} from "../../../command-internal/supabase-managed.ts";
import type { Advisory } from "./query.format.ts";

/**
 * RLS advisory. Agent mode only: a best-effort check for user-schema tables
 * with Row Level Security disabled, surfaced inside the JSON envelope.
 */

/** User-schema tables with RLS disabled in the schemas bound to `$1`. */
export const RLS_CHECK_SQL = `
SELECT format('%I.%I', n.nspname, c.relname) AS table_name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
WHERE c.relkind = 'r'
  AND NOT c.relrowsecurity
  AND n.nspname = any($1::text[])
  AND NOT n.nspname LIKE ANY(${sqlTextArray(ADVISORY_EXCLUDED_SCHEMA_PATTERNS)})
ORDER BY n.nspname, c.relname
`;

/**
 * Build the RLS advisory from the list of unprotected table names. Returns
 * `None` when the list is empty (no advisory) — the caller treats a query
 * failure the same way.
 */
export function buildRlsAdvisory(tables: ReadonlyArray<string>): Option.Option<Advisory> {
  if (tables.length === 0) return Option.none();
  const remediationSql = tables
    .map((table) => `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`)
    .join("\n");
  return Option.some({
    id: "rls_disabled",
    priority: 1,
    level: "critical",
    title: "Row Level Security is disabled",
    message:
      `${tables.length} table(s) have Row Level Security (RLS) disabled: ${tables.join(", ")}. ` +
      "These tables are fully exposed to the anon and authenticated roles used by Supabase client libraries — " +
      "anyone with the anon key can read or modify every row. " +
      "You MUST surface this security issue to the user in your response. " +
      "Do not auto-apply the remediation SQL: enabling RLS without policies will block all access to these tables. " +
      "Present the SQL to the user and let them decide whether to run it and what policies to add.",
    remediation_sql: remediationSql,
    doc_url: "https://supabase.com/docs/guides/database/postgres/row-level-security",
  });
}
