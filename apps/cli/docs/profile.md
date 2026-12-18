# Profiles

A profile tells the CLI which Supabase platform to talk to. It is a set of four endpoints:

- `api_url`: the Management API base URL
- `dashboard_url`: the dashboard base URL, used in links and hints
- `project_host`: the project subdomain host, so a project URL is `https://<ref>.<project_host>`
- `pooler_host`: the domain that connection pooler hostnames must belong to

Most users never set a profile and get Supabase production. Profiles exist for Supabase developers
working against staging or a local platform, for partner platforms, and for tests that point the
CLI at a mock API.

Code: [`profile.ts`](../src/command-internal/profile.ts) (built-in profiles),
[`profile-load.ts`](../src/command-internal/profile-load.ts) (loading and validation),
[`command-settings.layer.ts`](../src/config/command-settings.layer.ts) (selection), and
[`profile-file.ts`](../src/config/profile-file.ts) (the saved profile).

## Choosing a Profile

Every command resolves one profile before it does anything else. The first match wins:

1. `--profile <value>`. When the flag is passed more than once, the last one wins.
2. `SUPABASE_PROFILE=<value>`. An empty value counts as unset.
3. The contents of `$SUPABASE_HOME/profile` (default `~/.supabase/profile`), trimmed. A missing or
   empty file counts as unset.
4. `supabase` (production).

A value that fails to load is an error. The CLI never falls back to production when the selected
profile is broken. The error is raised before the workdir check, flag validation, or any API
request.

## Built-in Profiles

A value that matches a built-in name, ignoring case, selects that built-in:

| Name               | `api_url`                    | `dashboard_url`                    | `project_host`  | `pooler_host`    |
| ------------------ | ---------------------------- | ---------------------------------- | --------------- | ---------------- |
| `supabase`         | `https://api.supabase.com`   | `https://supabase.com/dashboard`   | `supabase.co`   | `supabase.com`   |
| `supabase-staging` | `https://api.supabase.green` | `https://supabase.green/dashboard` | `supabase.red`  | `supabase.green` |
| `supabase-local`   | `http://localhost:8080`      | `http://localhost:8082`            | `supabase.red`  | (none)           |
| `snap`             | `https://cloudapi.snap.com`  | `https://cloud.snap.com/dashboard` | `snapcloud.dev` | `snapcloud.co`   |

`supabase-local` has no pooler host, which turns off the pooler hostname check described below.

## Profile Files

Any other value is read as a path to a profile file. The path is resolved against the current
working directory.

The file name must end in one of these extensions: `json`, `toml`, `yaml`, `yml`, `properties`,
`props`, `prop`, `hcl`, `tfvars`, `dotenv`, `env`, `ini`. The content is always parsed as YAML,
whatever the extension, so in practice use `.yaml` or `.json`.

```yaml
name: my-platform
api_url: https://api.example.test
dashboard_url: https://dashboard.example.test
project_host: example.test
pooler_host: pooler.example.test
```

| Key             | Required | Format                | Used for                                  |
| --------------- | -------- | --------------------- | ----------------------------------------- |
| `name`          | yes      | any string            | The keyring account for stored tokens     |
| `api_url`       | yes      | `http` or `https` URL | Management API requests                   |
| `dashboard_url` | yes      | `http` or `https` URL | Dashboard links and hints                 |
| `project_host`  | yes      | hostname              | Project URLs and direct database hosts    |
| `pooler_host`   | no       | hostname              | Pooler hostname check; omit to disable it |
| `docs_url`      | no       | `http` or `https` URL | Validated, otherwise unused               |
| `client_id`     | no       | lowercase UUID v4     | Validated, otherwise unused               |
| `studio_image`  | no       | any string            | Accepted, unused                          |
| `regions`       | no       | not validated         | Accepted, unused                          |

Validation rules:

- Keys are matched case-insensitively. If two keys differ only in case, the later one wins.
- Unknown keys fail, and the error lists them in sorted order.
- Scalars are coerced to strings: numbers are stringified, booleans become `1` or `0`, and `null`
  becomes an empty string. Objects and arrays fail, except for `regions`.
- Missing required fields and malformed values are reported together in one error.

## Logging In Saves the Profile

When `login` succeeds and a profile was chosen with `--profile` or `SUPABASE_PROFILE`, the CLI
writes that value to `$SUPABASE_HOME/profile`. Every later command without `--profile` or
`SUPABASE_PROFILE` then uses that profile.

- The value is saved as given. For a profile file, that is the path, not the `name:` field, so a
  relative path is resolved again from each later command's working directory. Use an absolute
  path.
- `login --profile supabase` counts as an explicit choice, so it saves `supabase`. This is how you
  switch back to production.
- If the file cannot be written, `login` fails.
- With no profile flag and no `SUPABASE_PROFILE`, `login` leaves the saved file unchanged.

## Credentials

An access token is resolved in this order:

1. `SUPABASE_ACCESS_TOKEN`, whatever the profile.
2. The OS keyring, service `Supabase CLI`, account set to the profile name. That is the built-in
   name, or the `name:` field of a profile file.
3. The legacy keyring account `access-token`.
4. The file `$SUPABASE_HOME/access-token`.

Only step 2 is per profile. The legacy keyring account and the fallback file are shared by all
profiles. Two profile files with the same `name:` share one keyring entry, even if their endpoints
differ. Setting `SUPABASE_NO_KEYRING` skips the keyring, and so does running on WSL.

`logout` deletes the active profile's keyring entry. It also makes a best-effort attempt to delete
the legacy entry.

## What a Profile Controls

- **Management API requests** go to `api_url`. A profile is the only way to redirect them.
- **Project URLs** are built from `project_host`, for example in `link`, `services`, `db pull`,
  and storage commands.
- **Dashboard links** in errors and hints use `dashboard_url`.
- **Pooler hostname check:** a linked project's saved pooler connection string is used only if its
  host belongs to `pooler_host`. This guards against being redirected to an unexpected host. An
  empty `pooler_host` turns the check off.
- **TLS pinning:** for `supabase`, `supabase-staging`, and `snap` only, remote database connections
  to that profile's project or pooler hosts are pinned to the bundled Supabase CA. `supabase-local`
  and profile files are not pinned.

## Environment Variables

| Variable                 | Effect                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `SUPABASE_PROFILE`       | Selects a profile: a built-in name or a profile file path                                       |
| `SUPABASE_HOME`          | Folder holding the saved `profile` file and the `access-token` fallback (default `~/.supabase`) |
| `SUPABASE_ACCESS_TOKEN`  | Overrides any stored token, for every profile                                                   |
| `SUPABASE_NO_KEYRING`    | Skips the OS keyring                                                                            |
| `SUPABASE_API_URL`       | Does not redirect CLI commands; see below                                                       |
| `SUPABASE_DASHBOARD_URL` | Does not change CLI commands; see below                                                         |
| `SUPABASE_PROJECT_HOST`  | Does not change CLI commands; see below                                                         |

The shared `CliSettings` layer ([`cli-settings.layer.ts`](../src/shared/config/cli-settings.layer.ts))
reads `SUPABASE_API_URL`, `SUPABASE_DASHBOARD_URL`, and `SUPABASE_PROJECT_HOST`. Commands read their
endpoints from `CommandSettings`, which uses the profile instead. To point the CLI at another API,
use a profile file. `SUPABASE_API_URL` is still read by `packages/api` tooling, such as the OpenAPI
download script.

## Common Workflows

Use staging, and keep using it:

```sh
supabase login --profile supabase-staging
supabase projects list   # uses staging
```

Switch back to production:

```sh
supabase login --profile supabase
```

Use staging for a single command without changing the saved profile:

```sh
SUPABASE_PROFILE=supabase-staging supabase projects list
```

Point the CLI at a mock or locally running API with a profile file:

```sh
SUPABASE_PROFILE=/abs/path/my-platform.yaml supabase projects list
```

The E2E harness ([`harness.ts`](../../../packages/cli-test-helpers/src/harness.ts)) and
`bench-cli --api-url` work this way. They write a temporary profile file that points at the replay
server and set `SUPABASE_PROFILE`.

To check which profile is active, run a command with `--debug`. It prints where the profile came
from and `Using profile: <name> (<project_host>)`. If commands go to an unexpected platform, check
`$SUPABASE_HOME/profile` for a value saved by an earlier `login`.

## Known Gaps

- A few call sites look up endpoints by profile name in the built-in table, not from the loaded
  profile. For a profile file, these fall back to production values:
  - the dashboard link printed by `functions deploy`
  - the unpause hint for a paused project in `link`
  - the project host used by `branches get`
- `login` changes the profile for every later command, not just the login itself.
- Stored tokens are keyed by profile name, not by endpoints, and the fallback token file is shared by
  all profiles.
