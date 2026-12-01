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
 * A PL/pgSQL `DO` block that clears the migration history, drops user schemas, non-managed
 * extensions, and `public`-schema objects, drops every RLS policy and every non-Supabase
 * publication database-wide (not just in `public`), and truncates the managed
 * `auth`/`supabase_functions` tables. The schema loop anti-joins `pg_depend` scoped by `classid`
 * to `pg_namespace` rows so an oid collision with another catalog cannot hide a user schema.
 * With `commitEach`, every step commits on its own, so the block must run outside an explicit
 * transaction.
 */
const dropObjectsBlock = (commitEach: boolean): string => {
  const commit = commitEach ? "\n    commit;" : "";
  return `do $$ declare
  rec record;
begin
  -- Cleared first so a partial per-object reset never reports migrations as applied.
  for rec in
    select *
    from pg_class c
    where c.relnamespace::regnamespace::name = 'supabase_migrations' and c.relkind = 'r'
  loop
    raise notice 'truncating table: %.%', rec.relnamespace::regnamespace::name, rec.relname;
    execute format('truncate %I.%I cascade', rec.relnamespace::regnamespace::name, rec.relname);${commit}
  end loop;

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

  -- truncate tables in auth and webhooks schema
  for rec in
    select *
    from pg_class c
    where
      (c.relnamespace::regnamespace::name = 'auth' and c.relname != 'schema_migrations'
      or c.relnamespace::regnamespace::name = 'supabase_functions' and c.relname != 'migrations')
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

/** SQLSTATE 53200 also covers plain out-of-memory; only a full lock table names shared memory. */
const isLockExhaustion = (error: DbExecError): boolean =>
  error.code === "53200" && /out of shared memory/iu.test(error.message);

const PARTIAL_STATE =
  "The database is partly reset: objects dropped before this error stay dropped and the migration history is cleared.";

const maxLocksSuggestion = (ref: string | undefined, isLocal: boolean, rerun: string): string => {
  const cause =
    "A single schema or table has more dependent objects than Postgres can lock in one transaction.";
  if (isLocal) {
    return `${cause} Set max_locks_per_transaction = 1024 under [db.settings] in supabase/config.toml, restart the local stack with ${aqua("supabase stop")} and ${aqua("supabase start")}, then ${rerun}.`;
  }
  if (ref === undefined) {
    return `${cause} Set max_locks_per_transaction (for example 1024) in postgresql.conf and restart Postgres, then ${rerun}.`;
  }
  return `${cause} Raise max_locks_per_transaction with ${aqua(
    `supabase postgres-config update --experimental --remote=${ref} --config max_locks_per_transaction=1024`,
  )}, or set max_locks_per_transaction = 1024 under [db.settings] in supabase/config.toml and run ${aqua(
    `supabase config push --remote=${ref}`,
  )}. Both restart the database: wait for the restart to finish, then ${rerun}.`;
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
 * that transaction runs out of lock slots does it retry with a commit after every step, where a
 * failure leaves the database partly reset and the suggestion says so.
 */
export const dropUserSchemas = Effect.fn("DropObjects.dropUserSchemas")(function* <E>(
  session: DbSession,
  options: DropUserSchemasOptions<E>,
): Effect.fn.Return<void, E, Output | CommandSettings> {
  const output = yield* Output;
  const { projectHost } = yield* CommandSettings;
  const rerun = options.rerun ?? "run the command again";
  // No `RESET ALL` before the drop: resetting would clear caller-supplied DB
  // URL runtime params (e.g. `options=-c statement_timeout=…`) on the remote
  // `db reset --db-url` path before the destructive statement runs.
  const atomic = session
    .exec("BEGIN")
    .pipe(
      Effect.andThen(
        session
          .exec(dropObjectsSql)
          .pipe(Effect.tapError(() => session.exec("ROLLBACK").pipe(Effect.ignore))),
      ),
      Effect.andThen(session.exec("COMMIT")),
    );
  const eachObject = Effect.gen(function* () {
    yield* output.raw(
      "Too many objects to drop in one transaction; dropping them one at a time instead.\n",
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
  yield* atomic.pipe(
    Effect.catch((error: DbExecError) =>
      isLockExhaustion(error) ? eachObject : Effect.fail(options.mapError(error.message)),
    ),
  );
});
