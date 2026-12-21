# Profiles

A profile decides which Supabase platform the CLI talks to. Most users never set one and get
production.

Profiles are for:

- Supabase developers using staging or a local platform
- partner platforms
- tests that point the CLI at a mock API

Each profile sets the API and dashboard addresses, plus the domains that projects and poolers live
on. See [Profile Files](#profile-files) for what each value means.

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
- A non-empty value with no file extension and no `/` or `\` is an unknown profile. The error lists
  the built-ins, and suggests the closest one when there is a close match, such as
  `supabase-staging` for `staging`.
- Any other value is treated as a path to a profile file.
- If the selected profile fails to load, the command fails instead of falling back to production.
  One exception: if `$SUPABASE_HOME/profile` exists but can't be read, the command uses `supabase`,
  and `--debug` shows the read error.
- Every profile error says where the value came from. For a saved value, it also says how to reset
  it.

## Built-in Profiles

The CLI ships with these profiles. Pick one by name, such as `--profile supabase-staging`. The
columns use the same keys as a profile file.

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
pooler_host: example.test
```

| Key             | Required | Format      | Meaning                                                                         |
| --------------- | -------- | ----------- | ------------------------------------------------------------------------------- |
| `name`          | yes      | any string  | Name for this profile. Login tokens saved in the OS keyring are stored under it |
| `api_url`       | yes      | http(s) URL | Management API address                                                          |
| `dashboard_url` | yes      | http(s) URL | Dashboard address, used in links                                                |
| `project_host`  | yes      | hostname    | Domain projects live on, as in `<ref>.<project_host>`                           |
| `pooler_host`   | no       | hostname    | Registrable domain of pooler hosts. Leave out to skip the check                 |

`pooler_host` is the registrable domain, not the full pooler host: `supabase.com` covers
`aws-0-us-east-1.pooler.supabase.com`.

The CLI also accepts these keys but ignores them: `docs_url` (must be an http(s) URL), `client_id`
(must be a lowercase UUID v4), `studio_image`, and `regions`.

Rules:

- Relative paths are resolved from the current folder.
- The file is always read as YAML. The name must end in a config extension such as `.yaml`,
  `.yml`, or `.json`.
- Key names ignore case.
- Unknown keys are an error.
- Numbers and booleans are turned into strings. Lists and objects are an error, except in `regions`.
- Errors are reported in stages: unknown keys first, then wrong value types, then missing or
  invalid values. Each error lists every problem found at that stage.

## `login` Saves the Profile

If you pass `--profile` or `SUPABASE_PROFILE` to `login`, a successful login saves that value to
`$SUPABASE_HOME/profile`. Later commands use it as their default. A command's `--profile` or
`SUPABASE_PROFILE` still takes precedence.

- Built-in names are saved as given. Profile file paths are saved as absolute paths.
- For any profile other than `supabase`, `login` prints `Saved profile "<value>" as the default
  for future commands.` in text output. JSON and stream-json output stay unchanged.
- `login --profile supabase` saves production again, without that message.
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
  `name:` share a keyring token.
- Without a keyring, `login` saves the token to the shared `$SUPABASE_HOME/access-token` file.
- `SUPABASE_NO_KEYRING=1` skips the keyring. Only the value `1` counts. WSL always skips it.
- `logout` deletes the `$SUPABASE_HOME/access-token` file, the old shared keyring account, and the
  profile's keyring entry. If the profile's keyring entry existed, it then clears every other
  `Supabase CLI` keyring entry too: other profiles' tokens and saved project database passwords. If
  it didn't exist, `logout` reports that you weren't logged in and leaves the other entries alone.

## Security Checks

| Check             | Applies to                             | What it does                                                                                               |
| ----------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Pooler host check | Profiles with a `pooler_host`          | Ignores a pooler connection string, saved or fetched from the API, whose host is off-domain                |
| TLS pinning       | `supabase`, `supabase-staging`, `snap` | Requires TLS on remote database connections and verifies them against the bundled Supabase CA certificates |

TLS pinning details:

- It goes by profile name, so a profile file whose `name:` is one of these three is pinned too,
  using that built-in's hosts.
- It only applies to hosts on that profile's project or pooler domain.
- It skips connections that already set `sslmode`.
- A root certificate you set yourself replaces the bundled one.

## Environment Variables

| Variable                 | Effect                                                              |
| ------------------------ | ------------------------------------------------------------------- |
| `SUPABASE_PROFILE`       | Picks a profile: a built-in name or a file path                     |
| `SUPABASE_HOME`          | Folder for the saved profile and token file (default `~/.supabase`) |
| `SUPABASE_ACCESS_TOKEN`  | Overrides any saved token                                           |
| `SUPABASE_NO_KEYRING`    | Set to `1` to skip the OS keyring                                   |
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
| See which profile is active      | `supabase projects list --debug`, then look for `Using profile:`     |

- `Using profile: <name> (<project_host>)` is printed only by commands that build the Management
  API client (not `login`), once a token is found.
- The E2E harness ([`harness.ts`](../../../packages/cli-test-helpers/src/harness.ts)) and
  `bench-cli --api-url` write a temporary profile file, set `SUPABASE_PROFILE`, and set
  `SUPABASE_ACCESS_TOKEN` to a test token.
- When you point the CLI at a mock API yourself, set a test token too, for example
  `SUPABASE_ACCESS_TOKEN=sbp_0000000000000000000000000000000000000000`. Otherwise the CLI sends
  whatever token it finds to the mock, which can be your production token.
- If commands hit the wrong platform, check `$SUPABASE_HOME/profile` for a value saved by an old
  `login`.

## Known Gaps

- These look up the built-in profile by name, so a profile file gets production values (or the
  matching built-in's, if its `name:` is one):
  - the dashboard link from `functions deploy`
  - the "unpause your project" hint in `link`
  - the project host in `branches get`
- `login` changes the default profile for every later command, not just for the login.
- Keyring tokens are stored by profile name, not by endpoints.
- When `logout` clears the keyring, it removes every profile's saved tokens, not just the active one.
- The token file and the old keyring account are shared by all profiles.
