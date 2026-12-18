# Compute commands

The experimental Compute command family runs application containers alongside a
project; it is separate from the database instance size. Its commands and local
configuration may change incompatibly while experimental. The family is opt in. Enable it with
`SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1` or by setting `enabled = true` under
`[experimental.compute]` in `supabase/config.toml`.

The environment variable accepts a boolean (`1`, `t`, `T`, `TRUE`, `true`, `True` / `0`, `f`, `F`, `FALSE`, `false`, `False`;
other casings such as `tRue` fail) to enable or disable the family. When it is unset or empty, the config file is used; any
non-boolean value reports an
invalid feature-flag value on Compute paths (including their completion), root
help, or root-level completion before a subcommand is chosen.
Unrelated commands do not resolve the Compute flag. Unreadable or malformed
configuration leaves Compute disabled. An environment opt-in applies only to
that process; use the project setting to share the opt-in with teammates and CI.

```toml
[experimental.compute]
enabled = true
```

For `supabase/config.json`, use the equivalent JSON object:

```json
{
  "experimental": {
    "compute": {
      "enabled": true
    }
  }
}
```

The older forms, `SUPABASE_EXPERIMENTAL_COMPUTE=1` and `compute = true` directly under
`[experimental]`, still work but are deprecated and print a warning on stderr. The new form wins
when both are set.
When enabled, the CLI exposes:

- `supabase compute new`
- `supabase compute push`
- `supabase compute list`
- `supabase compute status`
- `supabase compute logs`
- `supabase compute delete`

`supabase compute logs` remains available until v4 with its existing `--tail`,
`--kind`, and `-f/--follow` options. It prints a deprecation warning on stderr.
For the new log browser, read Compute logs with `supabase logs --remote --service compute`. Use
`--resource <name>` to select an application and `--kind app|requests|builds` to
select its log stream. Press `L` in the interactive browser to load more logs.

Compute source directories live under `supabase/compute/<name>/`.

`compute new` edits TOML configuration. It refuses projects whose authoritative
configuration is JSON before prompting or writing, so it cannot save deployment
settings into an ignored file. To deploy a source directory without a Compute
configuration entry, `compute push` requires an explicit `--exposure public` or
`--exposure private`. Record the entry in the authoritative config to persist
its deployment settings.

`compute push` and `compute delete` change the remote project, so both ask for
confirmation first, and both default to no. `compute delete` asks for the
compute's name to be typed back. Pass `--yes`, or set `SUPABASE_YES` in your
shell, to confirm in scripts and CI; without it, a run that cannot prompt fails
before changing anything.

## Excluding files from the build context

`compute push` packages a compute's source directory into the build context, minus the paths
that `[compute.<name>] exclude` matches. Patterns follow `.gitignore`'s path rules:

- A pattern matches that name at any depth unless a `/` other than a trailing one anchors it
  at the compute's source directory: `dist/` matches every `dist` directory, `/dist/` only
  the top-level one.
- A trailing `/` matches directories only. Repeated trailing separators count as one, so
  `dist/` and `dist//` are the same pattern.
- `**` spans directories. Within one segment, `*`, `?` and character classes such as `[a-z]`
  work as in the CLI's other glob options; a class negates with `^` (`[^a]`), not `!`.

An excluded directory is not descended into, so everything beneath it is out too, and the
`excluded <n> paths` count on the packaged line counts the directory, not its contents. For
the same reason, a trailing `**` matches what is inside a directory rather than the directory
itself: `cache/**` empties `cache` and keeps the directory, while `cache` removes it.

Re-inclusion with `!` is refused rather than read as a file name: a pattern re-admitting a
path beneath an excluded directory could never be reached. Empty patterns, empty path
segments (`src//dist`) and malformed character classes are refused too. Every refusal names
the compute and the pattern, and happens before anything is packaged or uploaded.

`compute push` applies only the patterns recorded in the config; it has no built-in defaults,
so a compute without an `exclude` key uploads its whole source directory. `compute new`
writes the selected runtime's default list into the project config, where it can be edited.

A source whose every file is excluded fails before upload with an error naming the compute's `exclude` setting.
An excluded symbolic link is skipped before the CLI checks whether it points outside the
source directory, so excluding a hoisted `node_modules` link resolves the escaping-link error.

## Migrating Edge Functions into a compute

`supabase compute functions new <name>` builds a compute from the Edge Functions already deployed to
a project, so one instance serves them. The command is experimental and may change. It takes the
project from `--remote=<ref>` or the linked project, reads it without changing it, and always
scaffolds the `deno` runtime. The compute is public unless `--exposure private` is passed, since
functions are HTTP endpoints.

```sh
supabase compute functions new api --remote=<ref>
```

The command first lists the project's functions and fails before writing anything if there are none.

### Choosing the functions

A terminal is asked which functions to migrate, with a search bar and an "All functions" entry at the
top. Without a terminal (piped input, JSON output) every function is migrated. Pass `--function <slug>`,
repeated for several, to choose them directly, which suits one compute per function:

```sh
supabase compute functions new hello --function hello
supabase compute functions new api --function hello --function webhook
```

`--function` values are always slugs and never mean "all", so a function deployed as `all` is selected
as `--function all`. A slug the project has not deployed is an error, reported before anything is
written.

#### One compute per function

`--each` creates a compute for every selected function, named after its slug, instead of one compute
for all of them:

```sh
supabase compute functions new --each --function hello --function webhook
```

It takes no compute name. Each compute holds a single function, so it serves that function at `/`
rather than `/<slug>/`. Every slug must be a valid compute name (lowercase letters, digits and
`-`), and every name and directory is checked before anything is written. If a later compute fails,
the ones already created stay and the command lists them. Deploy them together with
`supabase compute push`.

The command then scaffolds the compute, downloads each selected function into
`supabase/compute/<name>/functions/<slug>/`, and records `[compute.<name>]` in the config. Functions
are unbundled with Docker when it is running and on the server otherwise. If any step fails, what the
command wrote is removed and the config is left as it was. The target directory must be empty or
absent.

The compute directory holds:

| Path             | Purpose                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `main.ts`        | The gateway that routes requests to the functions.                        |
| `functions.json` | The functions the gateway serves and each one's settings.                 |
| `deno.json`      | Shared imports, plus a scope for each function's own imports (see below). |
| `functions/`     | The downloaded source, one directory per function.                        |

The original Edge Functions stay deployed and unchanged. Callers have to move to the compute's URL;
the CLI never deletes the hosted functions.

### How the gateway serves functions

- A request to `/<slug>/...` goes to that function, as with self-hosted Edge Functions. An unknown
  slug returns 404.
- When `functions.json` lists exactly one function, that function is the default: every path,
  including `/`, goes to it unchanged, with no slug prefix. Adding a second function with
  `compute functions pull`, or removing down to one with `compute functions delete`, switches the
  compute between the two routing modes.
- `/_internal/health` reports readiness. `/_internal/functions` lists each served `slug` with its
  `verify_jwt` setting and nothing else.
- A function is loaded on its first request. The gateway takes its handler from `Deno.serve(...)` or
  from `export default { fetch }`. A function that fails to load returns 503 and is retried on the
  next request, and one that throws while handling a request returns 500. The details are in the
  compute's logs.
- With `verify_jwt` true, the request needs a valid Supabase JWT or it receives a 401. Preflight
  `OPTIONS` requests skip the check.

`functions.json` maps each slug to the settings below. Paths are relative to the compute directory,
and the gateway serves only the slugs listed.

```json
{
  "functions": {
    "hello": {
      "name": "hello",
      "entrypoint": "functions/hello/index.ts",
      "verify_jwt": true,
      "version": 3,
      "import_map_path": "functions/hello/deno.json"
    }
  }
}
```

`verify_jwt` is copied from the deployed function, and is on when the platform recorded no value.
`import_map_path` appears only for functions that have an import map. The platform records it as a
path inside the temporary directory the function was bundled from, so the CLI rewrites it to where
the file was downloaded, the same way it does the entrypoint. When none is recorded, a `deno.json` or
`deno.jsonc` beside the entrypoint is used.

### Secrets and the secrets scope

The gateway needs the project's `SUPABASE_*` values (the project URL and its keys) at startup. If it
does not receive them, every request fails with a 500, including `/_internal/health`. Functions read
their own secrets with `Deno.env.get("NAME")`.

`secrets_scope` in `[compute.<name>]` decides which secrets the compute receives:

| Value      | Secrets the compute receives                     |
| ---------- | ------------------------------------------------ |
| `all`      | Every defined secret (the default).              |
| `supabase` | Only the `SUPABASE_*` defaults.                  |
| `none`     | None.                                            |
| `custom`   | A named list, set with `--secrets-scope:custom`. |

For a migrated compute, use `all`, or `supabase` when none of its functions needs a secret of its
own. `none` leaves the gateway unable to start. When migrating, the `compute functions new` prompt offers only
`all` and `supabase`, and `--secrets-scope none` prints a warning. A custom list should include the
`SUPABASE_*` names the gateway needs. `compute push --secrets-scope` overrides the recorded value for
that deploy only.

The compute receives secrets the project already has. Set a function's own secrets with
`supabase secrets set` before deploying.

### Per-function imports

A function deployed with its own `deno.json`, `deno.jsonc` or `import_map.json` keeps its own
imports. A single Deno process cannot switch import maps per function, so `compute functions new` merges each
function's `imports` into the compute's root `deno.json` under `scopes`, keyed
`./functions/<slug>/`. Two functions can map the same name to different packages or versions.

```json
{
  "imports": { "@supabase/server": "npm:@supabase/server@^1" },
  "scopes": {
    "./functions/a/": { "lib": "npm:ms@0.7.3", "@/": "./functions/a/src/" },
    "./functions/b/": { "lib": "npm:ms@2.1.3" }
  }
}
```

Relative values are rewritten to be relative to the compute directory, so `"@/": "./src/"` in
`functions/a/deno.json` becomes `"./functions/a/src/"`. The root `imports` are the fallback for
functions with no import map of their own.

- Only `imports` and `scopes` are applied per function. Other settings in a function's own config,
  such as `compilerOptions` or `nodeModulesDir`, are ignored.
- The scopes are generated when the compute is created. Editing a function's own config later does
  not update the root `deno.json`; edit the matching scope there as well.
- A function's remote dependencies are not cached at build time, so its first request can be slow.

### Pulling more functions

`supabase compute functions pull <name>` downloads more deployed functions into a compute that
`compute functions new` created. It takes the project from the linked project or `--remote`, offers
the same picker, and accepts `--function <slug>`. The functions are added to `functions.json`, and
their import scopes to `deno.json`.

```sh
supabase compute functions pull api --function checkout
```

A function the compute already holds is skipped with a warning, so edits you made are never
replaced by accident. Pass `--force` to replace the local copy with the deployed version, discarding
those edits. If a download fails, the directories that run created are removed and `functions.json`
is left as it was.

### Removing functions

`supabase compute functions delete <name>` removes functions from a compute on disk: their
directories, their `functions.json` entries and the import scopes generated for them. A terminal is
asked which functions to remove and to confirm; scripts pass `--function <slug>` and `--yes`. It does
not touch the deployed compute, which keeps serving the function until the next `compute push`.

```sh
supabase compute functions delete api --function checkout --yes
```

### Adding a function

`supabase functions new` writes to `supabase/functions/`, not into a compute, so add a function to a
migrated compute by hand:

1. Create `functions/<slug>/index.ts` in the compute directory. Serve with
   `Deno.serve((req) => new Response("ok"))` or `export default { fetch }`. The slug is the first
   path segment of the URL, so use letters, digits, `_` and `-`.
2. Add it to `functions.json`, with `verify_jwt` set to `true` unless the function is public:

   ```json
   "<slug>": {
     "name": "<slug>",
     "entrypoint": "functions/<slug>/index.ts",
     "verify_jwt": true,
     "version": 1
   }
   ```

3. Declare dependencies in the root `deno.json` `imports` to share them, using `npm:` or `jsr:`
   specifiers with a version. If this function needs a different version than the others, add a
   scope instead: `"scopes": { "./functions/<slug>/": { "<name>": "npm:<package>@<version>" } }`.
4. Make sure `secrets_scope` covers any secret the function reads.
5. Run `supabase compute push <name>`, then call `<url>/<slug>` (`<url>/` when it is the only function), with a user's access token when
   `verify_jwt` is true. `supabase compute status <name>` shows the URL.

To remove a function, use `compute functions delete`, then push again.

### Troubleshooting

| Symptom                                    | Cause and fix                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| "has no Edge Functions to migrate"         | The project has none, or the ref is wrong. Check with `supabase functions list --remote=<ref>`.  |
| Every request returns 500 with `MISSING_*` | The compute has no `SUPABASE_*` secrets. Fix `secrets_scope` and push again.                     |
| A function returns 503 `BOOT_ERROR`        | It failed to import. Read the compute's logs, fix the import or its scope, and push again.       |
| 404 for a function that exists             | It is not in `functions.json`, or its slug differs from the URL.                                 |
| A download fails                           | Docker unbundling failed. Start Docker, or confirm the function was deployed with a current CLI. |
