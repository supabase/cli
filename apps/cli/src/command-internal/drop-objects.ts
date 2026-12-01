import { Data, Effect, Redacted } from "effect";

import { CommandSettings } from "../config/command-settings.service.ts";
import { Output } from "../shared/output/output.service.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { aqua } from "./colors.ts";
import type { DbExecError } from "./db-connection.errors.ts";
import type { DbSession } from "./db-connection.service.ts";
import type { ResolvedTarget } from "./target/resolve-target.ts";
import { refFromDbUrl } from "./target/target-deprecation.ts";

/** Dropping the user-created database objects failed. */
export class MigrationDropError extends Data.TaggedError("MigrationDropError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbFinding;
  }
}

/**
 * A PL/pgSQL `DO` block that drops user schemas, non-managed extensions, and `public`-schema
 * objects, drops every RLS policy and every non-Supabase publication database-wide (not just in
 * `public`), and truncates the migration history and the managed `auth`/`supabase_functions`
 * tables. The schema loop anti-joins `pg_depend` scoped by `classid` to `pg_namespace` rows so an
 * oid collision with another catalog cannot hide a user schema. With `commitEach`, every step
 * commits on its own, so the block must run outside an explicit transaction, and the migration
 * history is cleared first so a partial reset never reports migrations as applied.
 */
const dropObjectsBlock = (commitEach: boolean): string => {
  const commit = commitEach ? "\n    commit;" : "";
  const migrationsFirst = commitEach
    ? `
  for rec in
    select *
    from pg_class c
    where c.relnamespace::regnamespace::name = 'supabase_migrations' and c.relkind = 'r'
  loop
    raise notice 'truncating table: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('truncate %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;
`
    : "";
  const migrationsLater = commitEach
    ? ""
    : "\n      or c.relnamespace::regnamespace::name = 'supabase_migrations'";
  return `do $$ declare
  rec record;
begin${migrationsFirst}
  -- schemas
  for rec in
    select pn.*
    from pg_catalog.pg_namespace pn
    left join pg_catalog.pg_depend pd on pd.objid = pn.oid and pd.classid = 'pg_catalog.pg_namespace'::regclass
    where pd.deptype is null
      and not pn.nspname like any(array['information\\_schema', 'pg\\_%', '\\_analytics', '\\_realtime', '\\_supavisor', 'pgbouncer', 'pgmq', 'pgsodium', 'pgtle', 'supabase\\_migrations', 'vault', 'extensions', 'public'])
      and pn.nspowner::regrole::text != 'supabase_admin'
  loop
    -- If an extension uses a schema it doesn't create, dropping the schema will cascade to also
    -- drop the extension. But if an extension creates its own schema, dropping the schema will
    -- throw an error. Hence, we drop schemas first while excluding those created by extensions.
    raise notice 'dropping schema: %', rec.nspname;
    execute format('drop schema if exists %I cascade', rec.nspname);${commit}
  end loop;

  -- extensions
  for rec in
    select *
    from pg_extension p
    where p.extname not in ('pg_graphql', 'pg_net', 'pg_stat_statements', 'pgcrypto', 'pgjwt', 'pgsodium', 'plpgsql', 'supabase_vault', 'uuid-ossp')
  loop
    raise notice 'dropping extension: %', rec.extname;
    execute format('drop extension if exists %I cascade', rec.extname);${commit}
  end loop;

  -- functions
  for rec in
    select *
    from pg_proc p
    where p.pronamespace::regnamespace::name = 'public'
  loop
    -- supports aggregate, function, and procedure
    raise notice 'dropping function: %.%', rec.pronamespace::regnamespace::name, rec.proname;
    execute format('drop routine if exists %I.%I(%s) cascade', rec.pronamespace::regnamespace::name, rec.proname, pg_catalog.pg_get_function_identity_arguments(rec.oid));${commit}
  end loop;

  -- views (necessary for views referencing objects in Supabase-managed schemas)
  for rec in
    select *
    from pg_class c
    where
      c.relnamespace::regnamespace::name = 'public'
      and c.relkind = 'v'
  loop
    raise notice 'dropping view: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('drop view if exists %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

  -- materialized views (necessary for materialized views referencing objects in Supabase-managed schemas)
  for rec in
    select *
    from pg_class c
    where
      c.relnamespace::regnamespace::name = 'public'
      and c.relkind = 'm'
  loop
    raise notice 'dropping materialized view: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('drop materialized view if exists %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

  -- tables (cascade to dependent objects)
  for rec in
    select *
    from pg_class c
    where
      c.relnamespace::regnamespace::name = 'public'
      and c.relkind not in ('c', 'S', 'v', 'm')
    order by c.relkind desc
  loop
    -- supports all table like relations, except views, complex types, and sequences
    raise notice 'dropping table: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('drop table if exists %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

  -- truncate tables in auth, webhooks, and migrations schema
  for rec in
    select *
    from pg_class c
    where
      (c.relnamespace::regnamespace::name = 'auth' and c.relname != 'schema_migrations'
      or c.relnamespace::regnamespace::name = 'supabase_functions' and c.relname != 'migrations'${migrationsLater})
      and c.relkind = 'r'
  loop
    raise notice 'truncating table: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('truncate %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

  -- sequences
  for rec in
    select *
    from pg_class c
    where
      c.relnamespace::regnamespace::name = 'public'
      and c.relkind = 's'
  loop
    raise notice 'dropping sequence: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('drop sequence if exists %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

  -- types
  for rec in
    select *
    from pg_type t
    where
      t.typnamespace::regnamespace::name = 'public'
      and typtype != 'b'
  loop
    raise notice 'dropping type: %.%', rec.typnamespace::regnamespace::name, rec.typname;
    execute format('drop type if exists %I.%I cascade', rec.typnamespace::regnamespace::name, rec.typname);${commit}
  end loop;

  -- policies
  for rec in
    select *
    from pg_policies p
  loop
    raise notice 'dropping policy: %', rec.policyname;
    execute format('drop policy if exists %I on %I.%I cascade', rec.policyname, rec.schemaname, rec.tablename);${commit}
  end loop;

  -- publications
  for rec in
    select *
    from pg_publication p
    where
      not p.pubname like any(array['supabase\\_realtime%', 'realtime\\_messages%'])
  loop
    raise notice 'dropping publication: %', rec.pubname;
    execute format('drop publication if exists %I', rec.pubname);${commit}
  end loop;
end $$;
`;
};

/** The drop block as one statement, run inside an explicit transaction. */
export const dropObjectsSql = dropObjectsBlock(false);

/** The drop block with a commit after every step, for databases too large for one transaction. */
export const dropObjectsEachSql = dropObjectsBlock(true);

/**
 * SQLSTATE 53200 also covers plain out-of-memory. Only a full lock table names
 * max_locks_per_transaction in its hint, and setting names stay untranslated in every locale.
 */
const isLockExhaustion = (error: DbExecError): boolean =>
  error.code === "53200" && /\bmax_locks_per_transaction\b/u.test(error.hint ?? "");

const PARTIAL_STATE =
  "The database may be partly reset: objects dropped before this error stay dropped, and the migration history may already be cleared.";

const maxLocksSuggestion = (ref: string | undefined, isLocal: boolean, rerun: string): string => {
  const cause = `A single schema or table has more dependent objects than Postgres can lock in one transaction. Check the current limit with ${aqua(
    "show max_locks_per_transaction;",
  )} and raise it above that value.`;
  if (isLocal) {
    return `${cause} Set it under [db.settings] in supabase/config.toml (for example max_locks_per_transaction = 1024), restart the local stack with ${aqua("supabase stop")} and ${aqua("supabase start")}, then ${rerun}.`;
  }
  if (ref === undefined) {
    return `${cause} Set it in postgresql.conf (for example max_locks_per_transaction = 1024) and restart Postgres, then ${rerun}.`;
  }
  return `${cause} Run ${aqua(
    `supabase postgres-config update --experimental --remote=${ref} --config max_locks_per_transaction=1024`,
  )}, or set it under [db.settings] in supabase/config.toml and run ${aqua(
    `supabase config push --remote=${ref}`,
  )}, using a value that suits your database in place of 1024. Both restart the database: wait for the restart to finish, then ${rerun}.`;
};

const projectRefOf = (target: ResolvedTarget, projectHost: string): string | undefined => {
  switch (target.kind) {
    case "linked":
      return target.ref;
    case "db-url":
      return refFromDbUrl(Redacted.value(target.url), projectHost);
    case "local":
      return undefined;
  }
};

export interface DropUserSchemasOptions<E> {
  readonly target: ResolvedTarget;
  readonly isLocal: boolean;
  readonly mapError: (message: string, suggestion?: string) => E;
  /** How to finish after a partial drop, completing "Fix the error above, then …". */
  readonly rerun?: string;
}

/**
 * Drops every user-created object in one transaction, so a failure changes nothing. Only when
 * that transaction runs out of lock slots and rolls back cleanly does it retry with a commit
 * after every step, where a failure may leave the database partly reset and the suggestion says
 * so.
 */
export const dropUserSchemas = Effect.fn("DropObjects.dropUserSchemas")(function* <E>(
  session: DbSession,
  options: DropUserSchemasOptions<E>,
): Effect.fn.Return<void, E, Output | CommandSettings> {
  const output = yield* Output;
  const { projectHost } = yield* CommandSettings;
  const rerun = options.rerun ?? "run the command again";
  const fail = (error: DbExecError) => options.mapError(error.message);
  yield* Effect.annotateCurrentSpan({ "drop.strategy": "transaction" });
  // No `RESET ALL` before the drop: resetting would clear caller-supplied DB
  // URL runtime params (e.g. `options=-c statement_timeout=…`) on the remote
  // `db reset --db-url` path before the destructive statement runs.
  yield* session.exec("BEGIN").pipe(Effect.mapError(fail));
  const dropFailure = yield* session.exec(dropObjectsSql).pipe(
    Effect.andThen(session.exec("COMMIT")),
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => undefined,
    }),
  );
  if (dropFailure === undefined) {
    return;
  }
  // A failed COMMIT has already ended the transaction, so this ROLLBACK only warns; it still
  // confirms the session is usable before the fallback runs on it.
  yield* session
    .exec("ROLLBACK")
    .pipe(
      Effect.mapError((rollbackError) =>
        options.mapError(
          `${dropFailure.message}\nRolling back the failed drop also failed: ${rollbackError.message}`,
        ),
      ),
    );
  if (!isLockExhaustion(dropFailure)) {
    return yield* Effect.fail(fail(dropFailure));
  }
  yield* Effect.annotateCurrentSpan({ "drop.strategy": "per-object" });
  yield* output.raw(
    `Too many objects to drop in one transaction; dropping them in separate transactions instead. If this stops partway, ${rerun}.\n`,
    "stderr",
  );
  yield* session
    .exec(dropObjectsEachSql)
    .pipe(
      Effect.mapError((error) =>
        options.mapError(
          error.message,
          `${PARTIAL_STATE} ${
            isLockExhaustion(error)
              ? maxLocksSuggestion(
                  projectRefOf(options.target, projectHost),
                  options.isLocal,
                  rerun,
                )
              : `Fix the error above, then ${rerun}.`
          }`,
        ),
      ),
    );
});
