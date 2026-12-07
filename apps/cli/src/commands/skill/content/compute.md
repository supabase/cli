Use this topic for Compute, an experimental feature: scaffolding a compute, migrating deployed Edge Functions into one, adding a function to it, and deploying it. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on. Compute commands and files may change incompatibly.

## Enabling Compute

- The `compute` commands exist only when the family is enabled. If `supabase compute --help` reports an unknown command, ask the user before enabling it, then set `SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1` in the environment, or `enabled = true` under `[experimental.compute]` in `supabase/config.toml` to share it with teammates and CI.
- `compute new` edits TOML and refuses a project whose config is JSON. Do not convert the config to work around it.

## Where things run

- `compute new` writes local files. With `--experimental-migrate-from-functions` it also reads the hosted project's functions, and never changes it.
- `compute push` and `compute delete` change a hosted project and need approval (see Deploying). `compute list`, `compute status`, and `compute logs` only read.
- A compute lives in `supabase/compute/<name>/` and is recorded as `[compute.<name>]` in the config. The name is also its hostname: lowercase letters, digits, and hyphens.

## Migrating Edge Functions into a compute

One compute can serve every Edge Function of a project from a single instance.

```bash
supabase compute new api --experimental-migrate-from-functions --remote=<ref>
```

- Use the project ref the user named. Without `--remote`, the linked project is used. The command fails before writing anything if the project has no functions, and removes what it wrote if a download fails.
- The runtime is always `deno`; `--runtime` with another value is an error.
- It downloads every function into `supabase/compute/<name>/functions/<slug>/`. Docker unbundles them when it is running; otherwise the server does, with a warning. The command refuses a target directory that is not empty.
- It writes `index.ts` (the gateway), `main.ts` (re-exports it), `deno.json`, and `functions.json` into the compute, and records `[compute.<name>]` with `runtime = "deno"`.
- The original Edge Functions stay deployed and unchanged. Callers must move to the compute's URL; never delete the hosted functions unless the user asks.

## How the gateway serves functions

- It routes `/<slug>/...` to that function, the way self-hosted Edge Functions do. An unknown slug is a 404. `/_internal/health` reports readiness and `/_internal/functions` lists each `slug` and its `verify_jwt`.
- It loads a function on its first request, capturing the handler from `Deno.serve` or from `export default { fetch }`. A function that fails to load returns 503 and is retried on the next request.
- `functions.json` maps each slug to `name`, `entrypoint`, `verify_jwt`, `version`, and, when it has one, `import_map_path`. All paths are relative to the compute directory. The gateway serves only the slugs listed there.
- With `verify_jwt` true, a request needs a valid Supabase JWT, or it gets a 401. Preflight `OPTIONS` requests skip the check. Copy `verify_jwt` from the hosted function; never set it to false unless the user says the function is public.

## Secrets and the secrets scope

- The gateway cannot start without the `SUPABASE_*` secrets (the project URL and its keys): every request fails with a 500, even `/_internal/health`. Functions read their own secrets from `Deno.env.get("NAME")`.
- `secrets_scope` decides which secrets the compute receives: `all` (every secret of the project, the default), `supabase` (only the `SUPABASE_*` defaults), `none`, or `custom` (a named list). For a migrated compute use `all`, or `supabase` when its functions need no secrets of their own. `none` leaves the gateway unable to start.
- When migrating, the `compute new` prompt offers only `all` and `supabase`. `--secrets-scope none` prints a warning. For a custom list, include the `SUPABASE_*` names the gateway needs.
- Set it with `--secrets-scope <all|supabase>` or `--secrets-scope:custom <names>` on `compute new`, or edit `secrets_scope` in `[compute.<name>]`. `compute push` can override it for one deploy only, and says so on stderr.
- Compute reads the project's secrets. A secret a function needs must exist in the project first: show the user the names the code reads and ask before running `supabase secrets set`, as described in `supabase skill display functions`. Never print secret values.

## Per-function imports and scopes

- A downloaded function's own `deno.json`, `deno.jsonc`, or `import_map.json` is honoured through Deno import map scopes. `compute new` merges each function's `imports` into the compute's root `deno.json` under `scopes`, keyed `./functions/<slug>/`. Two functions can map the same name to different packages or versions.
- Relative values are rewritten to be relative to the compute directory, so `"@/": "./src/"` in `functions/a/deno.json` becomes `"./functions/a/src/"` under the scope `./functions/a/`.
- The root `imports` in `deno.json` are the fallback for functions without their own map. Only `imports` and `scopes` are applied per function. Settings such as `compilerOptions` or `nodeModulesDir` in a function's own config are ignored.
- The scopes are generated once, when the compute is created. Editing a function's own `deno.json` later does not update the root: edit the matching scope in the root `deno.json` too.

## Adding a function to a migrated compute

`supabase functions new` writes into `supabase/functions/`, not into a compute, so add the function by hand:

1. Create `supabase/compute/<name>/functions/<slug>/index.ts`. Serve with `Deno.serve((req) => new Response("ok"))`, or `export default { fetch }`. The slug is the first path segment of the URL; use letters, digits, `_`, and `-`.
2. Add it to `functions.json`: `"<slug>": { "name": "<slug>", "entrypoint": "functions/<slug>/index.ts", "verify_jwt": true, "version": 1 }`. Use `verify_jwt` true unless the user asked for a public function.
3. For dependencies, add them to the root `deno.json` `imports` to share them. Use an `npm:` or `jsr:` specifier with a version. If this function needs a different version than the rest, add a scope: `"scopes": { "./functions/<slug>/": { "<name>": "npm:<package>@<version>" } }`.
4. Read secrets with `Deno.env.get`, and make sure the `secrets_scope` covers them.
5. Deploy it (see Deploying) and call it: `curl -i "<url>/<slug>"`, adding a user's access token when `verify_jwt` is true. Read the URL from `compute status`.

To remove a function, delete its directory and its `functions.json` entry, then deploy again.

## Deploying

```bash
supabase compute push <name> --remote=<ref>
```

- Deploying changes the hosted project. Unless approval is already present, the first run fails with "Confirmation required: Deploy compute <name>" and changes nothing. Show the user the compute name, the project ref, the secrets scope, and the function slugs from `functions.json`, then ask. After approval, run the same command again with `--yes` added.
- `--secrets-scope`, `--exposure`, and `--instances` override the recorded value for that deploy only. Prefer editing `[compute.<name>]` so the next push keeps it.
- The build runs on the server and is awaited. `--no-wait` returns once the deploy is accepted; then poll `supabase compute status <name>` until the build is no longer building.
- If the build fails, read `supabase compute logs <name> --kind builds` before changing anything. A function that fails to load shows up in the app logs: `supabase compute logs <name>`. The first request installs remote dependencies, so the first response can be slow.

```bash
supabase compute status <name> --remote=<ref>
supabase compute logs <name> --kind builds --remote=<ref>
```

## When something fails

- **"Project has no Edge Functions to migrate."** The project has none, or the ref is wrong. Confirm with `supabase functions list --remote=<ref>`.
- **A download error.** Docker unbundling failed: the error suggests `--use-api` on `functions download`. For a migration, ask the user to start Docker, or retry after confirming the function was deployed with a current CLI.
- **Every request returns 500 with a `MISSING_` code.** The compute has no `SUPABASE_*` secrets: fix `secrets_scope` and deploy again.
- **A function returns 503 `BOOT_ERROR`.** It failed to import. Read the app logs, fix the import or its scope, and deploy again.
- **A 404 for a function that exists.** It is not in `functions.json`, or the slug differs from the URL.
