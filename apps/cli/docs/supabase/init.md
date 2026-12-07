## supabase-init

Initialize configurations for Supabase local development.

A `supabase/config.jsonc` file is created in your current working directory. This configuration is specific to each local project.

> You may override the directory path by specifying the `SUPABASE_WORKDIR` environment variable or `--workdir` flag.

The command also creates `supabase/README.md`, which explains the directory, when that file does not already exist. An existing `README.md` is never replaced, even with `--force`.

Along with `config.jsonc`, the `supabase` directory can contain directories such as `migrations`, `functions`, and `tests`.

With `--use-orioledb`, the command writes the OrioleDB version to `db.orioledb_version` in `supabase/config.jsonc`; `--experimental` is not required.

With `--force`, the command replaces the project config with a fresh `supabase/config.jsonc` and removes any `supabase/config.json` or `supabase/config.toml`. Use `supabase config convert --to toml` to switch an initialized project back to TOML.
