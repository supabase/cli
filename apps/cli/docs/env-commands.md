# Env commands

The experimental `env` command family manages the secrets and variables of a project's
environments. Branches receive the values of their environment when they deploy: the default
branch uses `production`, and every other branch uses `development`. The commands and the
Management API endpoints they call are in beta, may change incompatibly, and may not be enabled
for every account yet.

The family is opt in. Enable it with `SUPABASE_EXPERIMENTAL_ENVIRONMENTS_ENABLED=1`, or set
`enabled = true` under `[experimental.environments]` in `supabase/config.toml`:

```toml
[experimental.environments]
enabled = true
```

The environment variable accepts the same booleans as other experimental switches. When it is
unset or empty, the config file is used. Unrelated commands do not resolve it.

## `supabase env list`

```sh
supabase env list --environment <production|development>
```

Lists the secrets and variables of one environment, sorted by name. Variables show their values.
Secrets show `(secret)`, because their values can never be read back. `--environment` is required.

```text
 NAME               VALUE                         UPDATED AT (UTC)
 SITE_URL           https://preview.example.com   2026-12-01 10:22:05
 STRIPE_SECRET_KEY  (secret)                      2026-11-30 08:01:44
```

With `--output-format json` or `stream-json`, the result is one object. Secrets have no `value`
key:

```json
{
  "project_ref": "abcdefghijklmnopqrst",
  "environment": "development",
  "entries": [
    {
      "name": "SITE_URL",
      "kind": "variable",
      "value": "https://preview.example.com",
      "created_at": "2026-12-01T10:22:05Z",
      "updated_at": "2026-12-01T10:22:05Z"
    },
    {
      "name": "STRIPE_SECRET_KEY",
      "kind": "secret",
      "created_at": "2026-11-30T08:01:44Z",
      "updated_at": "2026-11-30T08:01:44Z"
    }
  ]
}
```

`-o`/`--output` is not supported; use `--output-format`. Like `env set`, `env list` acts on the
parent project. Listing needs permission to read both the secrets and the variables: an OAuth app
needs the `secrets:read` and `environment:read` scopes.

## `supabase env set`

```sh
supabase env set <NAME> [VALUE] --environment <production|development> [--visible]
```

A value is stored as a secret unless `--visible` is passed. Secrets are write-only: no command
returns their value after it is saved. Variables set with `--visible` stay readable.

A secret value is never taken as an argument, so it does not land in shell history. On a terminal,
`env set` prompts for it with hidden input. In scripts and CI, pipe it on stdin; one trailing line
break is dropped:

```sh
printf %s "$STRIPE_SECRET_KEY" | supabase env set STRIPE_SECRET_KEY --environment production --yes
```

A variable's value can be given as an argument, entered at a prompt, or piped on stdin.

Names may contain letters, digits and underscores, cannot start with a digit, and cannot start
with `SUPABASE_`. Secrets and variables share one set of names per environment. Values must be a
single line; escape line breaks yourself, for example as `\n`.

`env set` acts on the parent project, never on a branch: `--remote` takes a project ref, and the
linked project resolves to its parent. It writes to the remote project, so it asks for
confirmation first and defaults to no. Pass `--yes`, or set `SUPABASE_YES` in your shell, to
confirm in scripts and CI.

A new value reaches a branch on that branch's next deploy.

## `supabase env unset`

```sh
supabase env unset <NAME> --environment <production|development>
```

Removes one secret or variable from an environment. You don't need to say which kind it is:
`env unset` reads the environment's names first, then removes the entry through the matching
endpoint. A name that is in neither list is an error, reported before anything is removed.

Like `env set`, `env unset` acts on the parent project and asks for confirmation first, defaulting
to no. Pass `--yes`, or set `SUPABASE_YES` in your shell, to confirm in scripts and CI.

```text
Unset secret STRIPE_SECRET_KEY on the development environment. Branches that use it lose the value on their next deploy.
```

With `--output-format json` or `stream-json`, the result is one object:

```json
{
  "project_ref": "abcdefghijklmnopqrst",
  "environment": "development",
  "name": "STRIPE_SECRET_KEY",
  "kind": "secret",
  "message": "Finished supabase env unset."
}
```

`-o`/`--output` is not supported; use `--output-format`. Unsetting needs permission to read both
lists and to remove the entry: an OAuth app needs `secrets:read` and `environment:read`, plus
`secrets:write` to remove a secret or `environment:write` to remove a variable.
