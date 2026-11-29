Use migrations for every schema change. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## The workflow

If the declarative schema directory holds `.sql` files, read "Declarative schemas" first; it names the directory.

1. Create the file with `supabase migration new "$MIGRATION_NAME"`. It writes an empty `supabase/migrations/<timestamp>_<name>.sql`. Never create or rename migration files by hand.
2. Write the SQL into that file.
3. Apply it to the local database with `supabase migration up`, which needs the running stack. `supabase db reset` rebuilds the local database from scratch instead (see Resetting).
4. Test locally.
5. Compare local files with the hosted history. If the user gave no project ref, run bare `supabase migration list --remote` once (read-only) and take the ref from its `Target:` line on stderr. Show the ref to the user and use `--remote="$PROJECT_REF"` from now on: `supabase migration list --remote="$PROJECT_REF"`. Each row has `local`, `remote`, and `time`. An empty `remote` means the migration is not applied there. An empty `local` means the history has a version with no local file. If a version has no local file, or pending local files are older than the latest remote version, go to "When remote history differs from local" before pushing.
6. Push to the hosted project as described in the next section.
7. After a successful push, run `migration list --remote` again to confirm local and remote match.

- Never edit a migration that the remote history already lists. Add a new migration instead.
- On a local connection error, run `supabase status` before anything else. Run `supabase start` only if the stack is stopped.

## Pushing to a hosted project

- Use the ref resolved in step 5 in every command below. The "Confirmation required" error also names the resolved ref.
- Run `db push --remote="$PROJECT_REF" --dry-run` first. It needs no approval and changes no data. Seeds are pushed only with `--include-seed`, and custom roles only with `--include-roles`; add them to the dry run too. `--include-roles` does nothing if `supabase/roles.sql` is missing. Text mode prints `Would push these migrations:` with the file names. In JSON (the agent default), read `migrations`, `seeds`, and `roles`. `upToDate: true` means nothing is pending.
- Show the user the target, the list, and each pending file's SQL, and ask. The "Confirmation required" error names only the action and the target.
- Unless `--skip-vault` is passed, `db push` also updates vault secrets from the `[db.vault]` section of the config when it applies migrations. The dry run does not list them. Before asking, read that section and name the keys, never the values, to the user.
- The CLI reads the migration files from disk on every run. Leave them unchanged until the push finishes. If they change, run the dry run again and ask again.
- Only after the user approves, run `db push --remote="$PROJECT_REF"` with the approved ref. The approval covers every pending migration at once. If the CLI reports "Confirmation required ... Nothing was changed", re-run the same command with `--yes` added. If the run succeeds, it is done; never repeat a hosted push.
- Use `db push`, not `migration up --remote`: only `db push` has `--dry-run` and `--skip-vault`. `migration up --remote` also updates vault secrets when no migration is pending.
- Without `--remote`, `db push` and `migration up` apply to the local database and never ask for approval.
- If a push fails, read the error before anything else. Files run one at a time, so earlier ones may already be applied, and a file with its own BEGIN/COMMIT or a no-transaction directive may be partly applied. Run `migration list --remote` to see which, and fix the failing file. Then dry-run and ask the user again. For auth or connection errors, follow the Errors guidance in the overview and do not edit migrations. Never re-run a failing command unchanged.

## Passwords for hosted databases

- A project ref, a branch, or bare `--remote` works with an access token alone: the CLI creates a temporary login role. Set `SUPABASE_DB_PASSWORD` in the environment only when the user supplies the database password. Prefer it over `--password`, and never write it into files.
- When this checkout is linked to a different project, `SUPABASE_DB_PASSWORD` is not sent to the target. For that ref, rely on the temporary login role or pass `--password`.
- `--password` exists on `db push`, `db pull`, `migration list`, and `migration repair`. It is rejected with a Postgres URL target, which carries its own credentials. `migration up`, `migration fetch`, and `db reset` have no `--password` flag.

## Generating a migration from database changes

- Use `db diff` when the schema was changed directly in a database and the change must become a migration. It builds a shadow database from `supabase/migrations` and compares it with the live database, which is the local one unless `--remote` is passed.
- `supabase db diff` prints the diff for review and writes nothing.
- `supabase db diff -f "$MIGRATION_NAME"` saves the complete diff as a new migration. The value is a name, not a path, and `-f` does not filter objects. A plan that spans transaction boundaries can write more than one file; JSON output lists every path in `files`. With no changes it prints `No schema changes found` and writes nothing.
- `db diff --remote="$PROJECT_REF"` previews hosted-only schema changes; it only reads the hosted database, so it needs no approval. Do not use it to capture them: a migration written by `db diff -f --remote` is not recorded in the remote history, so the next push runs it again on the hosted database. To capture hosted changes, use `db pull` (see the history section).
- Read every generated file. If the CLI warns about drop statements or destructive changes, tell the user.
- After `db diff -f` on the local database, the local database already has these changes, so `migration up` would likely fail. Check the migration with `supabase db reset`, which erases local data; ask the user first if they have local data to keep.
- Enable row level security on every new table in an exposed schema, and tell the user it needs policies: with RLS on and no policies, `anon` and `authenticated` get no access.
- After a schema change, ask the user whether to regenerate types with `supabase gen types`.
- pg-delta is the default. Use `--use-migra` only if it fails. The stack backend rejects it: "The stack backend only supports the pg-delta engine."
- `--from` and `--to` with `-o "$FILE"` write review SQL that is not a migration; `--remote` is rejected in that mode.

## When remote history differs from local

Run `supabase migration list --remote="$PROJECT_REF"` first, then match the situation.

- **`db push` reports "Remote migration versions not found in local migrations directory".** The history has versions with no local file. Ask the user whether the files are in version control and up to date. If not, run `supabase migration fetch --remote="$PROJECT_REF"`. If the user confirms those versions should no longer count as applied, use `migration repair --status reverted` with explicit versions.
- **`db push` reports "Found local migration files to be inserted before the last migration on remote database".** Ask the user whether the SQL was ever applied. If not, run `db push --remote="$PROJECT_REF" --include-all`, after a dry run with the same flags. If it was applied another way, use `migration repair --status applied` with explicit versions.
- **`db pull` reports that the remote migration history does not match local files.** A row with `local` and an empty `remote` is an unpushed migration: push it with the dry-run flow and never mark it applied. A row with `remote` and an empty `local` is the first bullet. Use `migration repair --status applied` only for versions the user confirms were applied by other means. Do not run the repair commands the CLI suggests word for word.
- **The hosted schema has changes that no local migration contains.** After the history matches, `supabase db pull --remote="$PROJECT_REF" "$MIGRATION_NAME"` writes the difference as a new local migration.

- `migration fetch` changes no hosted data. It rewrites every local file whose `<version>_<name>.sql` matches a history entry, using the recorded statements, not the original text, so comments are lost. With no prompt available, as in an agent run, it overwrites without asking. A local file with the same version but another name is left alone, so a version can end up duplicated. Commit or back up `supabase/migrations` first and check `git status` after.
- `db pull --remote` runs no SQL on the hosted database. It writes migration files and records them as applied in the remote history, so they never push. Before running it, run `supabase db diff --remote="$PROJECT_REF"` and show the user the SQL. The "Confirmation required" error does not list the files: ask the user, then re-run with `--yes`. If the diff changed since the user saw it, ask again. "No schema changes found" means there is nothing to pull; the command still exits with an error.
- `db push --include-all` runs the SQL of the older migrations. Use it only when the user confirms they were never applied.
- Pass explicit versions to `migration repair`. It edits only the history table, runs no migration SQL, and does not change the schema. With no versions it rewrites the whole history table: `--status applied` replaces it with the local files, and `--status reverted` clears it. Never run it without versions.
- `applied` needs a local file `supabase/migrations/<version>_*.sql` for each version and fails before changing anything if one is missing. `reverted` removes the versions from the history.
- On a hosted target, `migration repair` needs approval. The error says only how many migrations it marks, so list the versions and the status to the user yourself. Run it once; never repeat a repair that succeeded. A local target never asks.

## Resetting

- `supabase db reset` rebuilds the local database from the migrations and runs seeds as the config says. It deletes all local data and needs the running stack. `--no-seed` skips seeds.
- `--version "$VERSION"` resets up to that version, and a file `supabase/migrations/<version>_*.sql` must exist. `--last <n>` leaves out the most recent `n` migrations. The two flags cannot be used together.
- Never run `db reset --remote` unless the user explicitly asks. It drops every user schema in the hosted database and still needs approval. Tell the user it destroys hosted data.

## Declarative schemas

- A project uses declarative schemas when the declarative schema directory holds `.sql` files. The directory defaults to `supabase/schemas` and is set with `declarative_schema_path` under `[experimental.pgdelta]` in the config.
- In that case, run `supabase db schema declarative sync --help` and follow it instead of the `db diff` workflow. `--no-apply` generates the migration without changing the local database.

## Examples

```bash
supabase migration new "$MIGRATION_NAME"
supabase migration up
supabase db reset --no-seed
supabase db diff
supabase db diff -f "$MIGRATION_NAME"
supabase db diff --remote="$PROJECT_REF"
supabase migration list --remote="$PROJECT_REF"
supabase db push --remote="$PROJECT_REF" --dry-run
supabase db push --remote="$PROJECT_REF"
supabase migration fetch --remote="$PROJECT_REF"
supabase db pull --remote="$PROJECT_REF" "$MIGRATION_NAME"
supabase migration repair --status applied "$VERSION" --remote="$PROJECT_REF"
```

Set `MIGRATION_NAME`, `PROJECT_REF`, and `VERSION` to real values. Hosted examples follow the rules above.
