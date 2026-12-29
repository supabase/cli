## supabase-db-schema-declarative-sync

Generate a new migration by diffing your declarative schema files against the current migration state.

When no declarative schema exists yet, the command offers to run `generate` first, exporting from the local database. To start from a linked project or a database URL, run `generate --remote` or `generate --remote=<url>` yourself first. After computing the diff, you can optionally name the migration and apply it to the local database.

With `--exit-code`, the command is a non-interactive check that neither writes nor applies a migration. It exits `0` when there are no schema changes, `2` when there are changes, and `1` on errors, so scripts can tell drift from failure. With `--output-format json`, it also prints `changed`, `sql`, and `destructive`. `--fail-on-destructive` still takes precedence and exits `1` on destructive changes.

Enabled by default. When `[experimental.pgdelta] enabled = false` is set in config, pass the `--experimental` flag to run it.
