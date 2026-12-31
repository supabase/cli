Use migrations for every schema change. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## The workflow

If the declarative schema directory holds `.sql` files, read "Declarative schemas" first; it names the directory.

1. Create the file with `supabase migration new "$MIGRATION_NAME"`. It writes an empty `supabase/migrations/<timestamp>_<name>.sql`. Never create or rename migration files by hand.
2. Write the SQL into that file.
3. Apply it to the local database with `supabase migration up`, which needs the running stack. `supabase db reset` rebuilds it from scratch (see Resetting).
4. Test locally.
5. Compare local files with the hosted history. If the user named a project ref or branch, use it. Otherwise run bare `supabase migration list --remote` once (read-only) and take `target.project_ref` from its JSON output, not the stderr `Target:` line; on a branch-linked checkout it is the branch ref. Show the user the ref and use `--remote="$PROJECT_REF"` from now on: `supabase migration list --remote="$PROJECT_REF"`. Each row has `local`, `remote`, and `time`. An empty `remote` means the version is missing from the remote history. An empty `local` means the history has a version with no local file. If a version has no local file, or pending local files are older than the latest remote version, go to "When remote history differs from local" before pushing.
6. Push to the hosted project as described in the next section.
7. After a successful push, run `migration list --remote="$PROJECT_REF"` again to confirm local and remote match.

- Never edit a migration that the remote history already lists. Add a new migration instead.
- On a local connection error, run `supabase status` first; run `supabase start` only if the stack is stopped.

## Pushing to a hosted project

- Use the ref resolved in step 5 in every command below.
- Run `db push --remote="$PROJECT_REF" --dry-run` first, without `--yes` and with `SUPABASE_YES` unset: with either, its connection retry may remove the project's network bans. It changes no data. Seeds are pushed only with `--include-seed`, and custom roles only with `--include-roles`; add them to the dry run too. `--include-roles` does nothing if `supabase/roles.sql` is missing. In JSON (the agent default), read `migrations`, `seeds`, and `roles`. `upToDate: true` means nothing is pending.
- Show the user the target, the list, and each pending file's SQL, and ask. Redact secret literals (tokens, keys, passwords) in the SQL you show, keeping the rest.
- Unless `--skip-vault` is passed, `db push` also updates vault secrets from the `[db.vault]` section of the config when it applies migrations. A `[remotes.<name>]` block matching the target can add or override them. The dry run does not list them. Before asking, read both and name the keys, never the values, to the user.
- The CLI reads the migration files, the selected seed and role files, and the `[db.vault]` config on every run. Leave them unchanged until the push finishes. If any changes, run the dry run again and ask again.
- Only after the user approves, run `db push --remote="$PROJECT_REF"` with `--yes` added and exactly the flags of the approved dry run (`--include-seed`, `--include-roles`, `--skip-vault`, `--include-all` as used), minus `--dry-run`. The approval covers every pending migration at once. If the run succeeds, it is done; never repeat a hosted push.
- Use `db push`, not `migration up --remote`: only `db push` has `--dry-run` and `--skip-vault`.
- Without `--remote`, `db push` and `migration up` apply locally and never ask for approval.
- If a push fails, read the error before anything else. Files run one at a time, so earlier ones may already be applied, and a file with its own BEGIN/COMMIT or a no-transaction directive may be partly applied. Run `migration list --remote="$PROJECT_REF"` to see which. Before editing or retrying a migration that may be partly applied, inspect the affected hosted objects with `db query --remote="$PROJECT_REF" --read-only`, tell the user which statements already took effect, and make the fix account for them. Then dry-run and ask the user again. For auth or connection errors, follow the Errors guidance in the overview and do not edit migrations. Never re-run a failing command unchanged.

## Passwords for hosted databases

- A project ref, a branch, or bare `--remote` works with an access token alone: the CLI creates a temporary login role. Set `SUPABASE_DB_PASSWORD` in the environment only when the user supplies the database password. Prefer it over `--password`, and never write it into files.
- When this checkout is linked to a different project, `SUPABASE_DB_PASSWORD` is not sent to the target; use the temporary login role or `--password`.
- `--password` exists only on `db push`, `db pull`, `migration list`, and `migration repair`, and is rejected with a Postgres URL target.

## Generating a migration from database changes

- Use `db diff` when the schema was changed directly in a database and the change must become a migration. It builds a shadow database from `supabase/migrations` and compares it with the live database, which is the local one unless `--remote` is passed.
- `supabase db diff` prints the diff for review and writes nothing.
- `supabase db diff -f "$MIGRATION_NAME"` saves the complete diff as a new migration. The value is a name, not a path, and `-f` does not filter objects. It can write more than one file; JSON output lists every path in `files`. With no changes it prints `No schema changes found` and writes nothing.
- `db diff --remote="$PROJECT_REF"` previews hosted-only schema changes; it only reads the hosted database, so it needs no approval. Do not capture them with `db diff -f --remote`: that migration is not recorded in the remote history, so the next push reruns it on the hosted database. Use `db pull` (see the history section).
- Read every generated file. Tell the user about any CLI warning on drop or destructive statements.
- `db diff -f` also marks the migration applied in the local database, so `migration up` skips it, unless an older local migration is unapplied. Check the migration with `supabase db reset`, only after the user confirms local data can be discarded.
- Enable row level security on every new table in an exposed schema, and tell the user it needs policies: with RLS on and no policies, `anon` and `authenticated` get no access.
- After a schema change, ask whether to regenerate types with `supabase gen types`.
- If `db diff` fails, show the error to the user; do not switch diff engines.

## When remote history differs from local

Run `supabase migration list --remote="$PROJECT_REF"` first, then match the situation.

- **`db push` reports "Remote migration versions not found in local migrations directory".** The history has versions with no local file. Ask the user whether the files are in version control and up to date. If not, run `supabase migration fetch --remote="$PROJECT_REF"`. If the user confirms those versions should no longer count as applied, use `migration repair --status reverted` with explicit versions.
- **`db push` reports "Found local migration files to be inserted before the last migration on remote database".** Ask the user whether the SQL was ever applied. If not, run `db push --remote="$PROJECT_REF" --include-all`, after a dry run with the same flags. If it was applied another way, use `migration repair --status applied` with explicit versions.
- **`db pull` reports that the remote migration history does not match local files.** A row with `local` and an empty `remote` has no remote history record: ask the user whether that SQL already ran on the hosted database (check the schema with `db query --remote="$PROJECT_REF" --read-only` if unsure). If not, push with the dry-run flow; if it did, use `migration repair --status applied` with explicit versions. A row with `remote` and an empty `local` is the first bullet. Do not run the repair commands the CLI suggests word for word.
- **The hosted schema has changes that no local migration contains.** After the history matches, `supabase db pull --remote="$PROJECT_REF" "$MIGRATION_NAME"` writes the difference as a new local migration.

- `migration fetch` changes no hosted data. It overwrites matching local `<version>_<name>.sql` files with the recorded statements, so comments are lost, without asking. A file with the same version and another name is left alone and can duplicate. Commit or back up `supabase/migrations` first and check `git status` after.
- `db pull --remote` writes local migration files and records them as applied in the remote history without running the SQL on the hosted database. Before running it, run `supabase db diff --remote="$PROJECT_REF"` (read-only), show the user the SQL (redacted as above), and ask. Only after the user approves, run the pull with `--yes` added. If the diff changed since the user saw it, ask again. "No schema changes found" means there is nothing to pull; the command still exits with an error.
- `db push --include-all` runs the SQL of the older migrations. Use it only when the user confirms they were never applied.
- Pass explicit versions to `migration repair`. It edits only the history table and runs no SQL. With no versions it rewrites the whole history table: `--status applied` replaces it with the local files, and `--status reverted` clears it. Never run it without versions.
- `applied` needs a local file `supabase/migrations/<version>_*.sql` per version and fails without changing anything if one is missing. `reverted` removes the versions from the history.
- On a hosted target, `migration repair` needs approval: list the versions and the status to the user and ask, then run it once with `--yes` added. Never repeat a repair that succeeded. A local target never asks.

## Resetting

- `supabase db reset` rebuilds the local database from the migrations and runs seeds as the config says. It deletes all local data and needs the running stack. `--no-seed` skips seeds.
- `--version "$VERSION"` resets up to that version; the file `supabase/migrations/<version>_*.sql` must exist. `--last <n>` leaves out the most recent `n` migrations. The two flags cannot be used together.
- Never run `db reset --remote` unless the user explicitly asks. It drops every user schema and empties the `auth` tables, so all sign-in accounts are deleted, and still needs approval. Tell the user it destroys hosted data and accounts.

A local reset deletes all local data. Run it only when the user confirms that data can be discarded:

```bash
supabase db reset --no-seed
```

## Declarative schemas

- A project uses declarative schemas when the declarative schema directory holds `.sql` files. The directory defaults to `supabase/schemas` and is set with `declarative_schema_path` under `[experimental.pgdelta]` in the config.
- In that case, run `supabase db schema declarative sync --help` and follow it instead of the `db diff` workflow. `--no-apply` generates the migration without changing the local database.

## Examples

```bash
supabase migration new "$MIGRATION_NAME"
supabase migration up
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
