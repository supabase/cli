# Profiles

A profile decides which Supabase platform the CLI talks to. Most users never set one and get
production.

Profiles are for:

- Supabase developers using staging or a local platform
- partner platforms
- tests that point the CLI at a mock API

Each profile sets four values:

| Value           | Used for                                                         |
| --------------- | ---------------------------------------------------------------- |
| `api_url`       | Management API requests                                          |
| `dashboard_url` | Dashboard links in errors and hints                              |
| `project_host`  | Project URLs (`https://<ref>.<project_host>`) and database hosts |
| `pooler_host`   | Checking that pooler hostnames are on the expected domain        |

Code:

| File                                                                   | Role                   |
| ---------------------------------------------------------------------- | ---------------------- |
| [`profile.ts`](../src/command-internal/profile.ts)                     | Built-in profiles      |
| [`profile-load.ts`](../src/command-internal/profile-load.ts)           | Loading and validation |
| [`command-settings.layer.ts`](../src/config/command-settings.layer.ts) | Picking the profile    |
| [`profile-file.ts`](../src/config/profile-file.ts)                     | Saving the profile     |

## How the Profile Is Picked

The first match wins:

| Order | Source                                                        | Notes                        |
| ----- | ------------------------------------------------------------- | ---------------------------- |
| 1     | `--profile <value>`                                           | If repeated, the last wins   |
| 2     | `SUPABASE_PROFILE=<value>`                                    | Empty means unset            |
| 3     | `$SUPABASE_HOME/profile` file (default `~/.supabase/profile`) | Missing or empty means unset |
| 4     | `supabase`                                                    | Production                   |

- A value that matches a built-in name (any case) uses that built-in.
- Any other value is treated as a path to a profile file.
- If the profile fails to load, the command fails. It never falls back to production.

## Built-in Profiles

| Name               | `api_url`                    | `dashboard_url`                    | `project_host`  | `pooler_host`    |
| ------------------ | ---------------------------- | ---------------------------------- | --------------- | ---------------- |
| `supabase`         | `https://api.supabase.com`   | `https://supabase.com/dashboard`   | `supabase.co`   | `supabase.com`   |
| `supabase-staging` | `https://api.supabase.green` | `https://supabase.green/dashboard` | `supabase.red`  | `supabase.green` |
| `supabase-local`   | `http://localhost:8080`      | `http://localhost:8082`            | `supabase.red`  | none             |
| `snap`             | `https://cloudapi.snap.com`  | `https://cloud.snap.com/dashboard` | `snapcloud.dev` | `snapcloud.co`   |

## Profile Files

```yaml
name: my-platform
api_url: https://api.example.test
dashboard_url: https://dashboard.example.test
project_host: example.test
pooler_host: pooler.example.test
```

| Key             | Required | Format            | Purpose                                |
| --------------- | -------- | ----------------- | -------------------------------------- |
| `name`          | yes      | any string        | Keyring account for the saved token    |
| `api_url`       | yes      | http(s) URL       | See above                              |
| `dashboard_url` | yes      | http(s) URL       | See above                              |
| `project_host`  | yes      | hostname          | See above                              |
| `pooler_host`   | no       | hostname          | See above; leave out to skip the check |
| `docs_url`      | no       | http(s) URL       | Checked, not used                      |
| `client_id`     | no       | lowercase UUID v4 | Checked, not used                      |
| `studio_image`  | no       | any string        | Not used                               |
| `regions`       | no       | anything          | Not used                               |

Rules:

- Relative paths are resolved from the current folder.
- The file is always read as YAML. The name must end in a config extension such as `.yaml`,
  `.yml`, or `.json`.
- Key names ignore case.
- Unknown keys are an error.
- Numbers and booleans are turned into strings. Lists and objects are an error, except in `regions`.
- All missing or invalid fields are reported in one error.

## `login` Saves the Profile

If you pass `--profile` or `SUPABASE_PROFILE` to `login`, a successful login saves that value to
`$SUPABASE_HOME/profile`. Later commands use it until you change it.

- The value is saved exactly as given. Use an absolute path for profile files.
- `login --profile supabase` saves production again.
- With no profile given, `login` leaves the saved value alone.
- If the file can't be written, `login` fails.

## Access Tokens

The CLI looks for a token in this order:

| Order | Source                                        | Per profile? |
| ----- | --------------------------------------------- | ------------ |
| 1     | `SUPABASE_ACCESS_TOKEN`                       | no           |
| 2     | OS keyring, account = profile name            | yes          |
| 3     | OS keyring, old shared account `access-token` | no           |
| 4     | `$SUPABASE_HOME/access-token` file            | no           |

- The keyring service is `Supabase CLI`.
- The profile name is the built-in name, or the file's `name:` field. Two files with the same
  `name:` share a token.
- `SUPABASE_NO_KEYRING` skips the keyring. WSL always skips it.
- `logout` deletes the profile's keyring entry. It also tries to delete the old shared one.

## Security Checks

| Check             | Applies to                             | What it does                                                         |
| ----------------- | -------------------------------------- | -------------------------------------------------------------------- |
| Pooler host check | Profiles with a `pooler_host`          | Ignores a saved pooler connection string whose host is off-domain    |
| TLS pinning       | `supabase`, `supabase-staging`, `snap` | Pins remote database connections to the bundled Supabase certificate |

## Environment Variables

| Variable                 | Effect                                                              |
| ------------------------ | ------------------------------------------------------------------- |
| `SUPABASE_PROFILE`       | Picks a profile: a built-in name or a file path                     |
| `SUPABASE_HOME`          | Folder for the saved profile and token file (default `~/.supabase`) |
| `SUPABASE_ACCESS_TOKEN`  | Overrides any saved token                                           |
| `SUPABASE_NO_KEYRING`    | Skips the OS keyring                                                |
| `SUPABASE_API_URL`       | No effect on commands                                               |
| `SUPABASE_DASHBOARD_URL` | No effect on commands                                               |
| `SUPABASE_PROJECT_HOST`  | No effect on commands                                               |

The last three are read by [`cli-settings.layer.ts`](../src/shared/config/cli-settings.layer.ts),
but commands take their endpoints from the profile. `packages/api` tooling, such as the OpenAPI
download script, still uses `SUPABASE_API_URL`. To point the CLI at another API, use a profile file.

## Common Tasks

| Task                             | Command                                                              |
| -------------------------------- | -------------------------------------------------------------------- |
| Switch to staging and stay there | `supabase login --profile supabase-staging`                          |
| Switch back to production        | `supabase login --profile supabase`                                  |
| Use staging for one command      | `SUPABASE_PROFILE=supabase-staging supabase projects list`           |
| Use a mock or local API          | `SUPABASE_PROFILE=/abs/path/my-platform.yaml supabase projects list` |
| See which profile is active      | Add `--debug` and look for `Using profile: <name>`                   |

- The E2E harness ([`harness.ts`](../../../packages/cli-test-helpers/src/harness.ts)) and
  `bench-cli --api-url` write a temporary profile file and set `SUPABASE_PROFILE`.
- If commands hit the wrong platform, check `$SUPABASE_HOME/profile` for a value saved by an old
  `login`.

## Known Gaps

- These ignore profile files and always use production values:
  - the dashboard link from `functions deploy`
  - the "unpause your project" hint in `link`
  - the project host in `branches get`
- `login` changes the profile for every later command, not just for the login.
- Tokens are stored by profile name, not by endpoints.
- The token file and the old keyring account are shared by all profiles.
