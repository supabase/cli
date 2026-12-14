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

## Runtimes

`[compute.<name>] runtime` picks how a compute is built: `dockerfile` builds the source
directory's own `Dockerfile`, and `node`, `deno` and `functions` are catalog runtimes that run
the code on a platform-provided base image. `functions` runs Edge Functions code on Deno with
the APIs it expects from Edge Functions, such as `EdgeRuntime.waitUntil` and `Supabase.ai`.
It starts from `index.ts` at the root of the source directory, which serves requests with
`export default { fetch }` or `Deno.serve`. `compute push` guesses the runtime from marker files
only when none is recorded, and never guesses `functions`.

## Choosing the entry file

Each catalog runtime starts from a conventional entry at the root of the source directory, such
as `index.ts` for `functions`. A compute laid out that way needs no further setting. For any
other layout, `[compute.<name>] main` names the file the runtime starts from, relative to the
source directory and written with forward slashes:

```toml
[compute.hello]
runtime = "functions"
source = "supabase/compute"
main = "hello/index.ts"
```

`compute new` never writes `main`. `compute push` refuses a `main` that leaves the source
directory, does not exist, is matched by `exclude`, or is set on a `dockerfile` compute, whose
`ENTRYPOINT` or `CMD` decides how it starts. When `main` is set, the packaged line names it.

## Legacy source-tree bundling

A `functions` compute whose code imports files outside its source directory, such as
`../_shared/`, can upload them the way `supabase functions deploy` does. Set
`legacy_source_tree_bundling = true`, or pass `--legacy-source-tree-bundling` for one push:

```toml
[compute.hello]
runtime = "functions"
legacy_source_tree_bundling = true
```

`compute push` packages the source directory, minus `exclude`, as usual. It then walks the
imports from the entry (`index.ts`, or `main`) with the import map `supabase functions deploy`
would pick: a `deno.json` or `deno.jsonc` beside the entry, else
`supabase/functions/import_map.json`, plus any import map that file points to with `importMap`.
It adds the files the walk reaches outside the source directory. As with `functions deploy`,
those files must sit inside the project directory, the one that holds `supabase/`; an import
that reaches above it fails the push. The upload is rooted at the common parent of all of them,
and push sets `main` when the entry isn't `index.ts` at that root. `exclude` applies to the
source directory only, and push refuses an entry that `exclude` leaves out.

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
