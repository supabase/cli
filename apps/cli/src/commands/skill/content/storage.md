Use `supabase storage` to list, copy, move, and delete Storage objects. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## Before you run anything

- Every `storage` subcommand needs `--experimental` (or `SUPABASE_EXPERIMENTAL=1` in the environment). Without it the command fails with "must set the --experimental flag to run this command", and `--help` does not mention this. Add it to every command, including reads.
- Storage commands act on the local stack unless `--remote` is passed. Local commands need the running stack, as in the overview.
- Each run prints `Target: ...` on stderr. Check it before you trust the result.

## Paths

- Object paths are `ss:///<bucket>/<prefix>`: three slashes, then the bucket. `ss:///` alone is the root and lists buckets.
- Write three slashes. `ls`, `mv`, and `rm` reject other forms with "URL must match pattern ss:///bucket/[prefix]". `cp` does not: with two slashes, `ss://<bucket>/<path>` is accepted and the first segment of `<path>` is used as the bucket, so the copy silently targets the wrong bucket. Check the slashes before every `cp`.
- A local path has no scheme. Relative paths resolve against the current directory. A local path whose first segment contains a colon must be written `./<name>:...`, or the colon is read as a scheme.

## cp: upload, download, and what it cannot do

- Direction comes from which side is `ss:///`. A local source and an `ss:///` destination is an upload. An `ss:///` source and a local destination is a download. Nothing else is supported.
- Upload and download of a single object work without `-r`. A directory or prefix needs `-r`/`--recursive`.
- Single-object upload does not overwrite. If the object already exists, it fails with the gateway's duplicate error. Pick a new key, or `rm` the object first after the user agrees. A recursive upload overwrites existing objects under the destination.
- A non-recursive upload uses the destination as the full object key and never appends the file name. Write `ss:///<bucket>/<prefix>/<file-name>`. The bucket must already exist.
- A recursive upload creates a missing bucket when it has files to send, even for a bare `ss:///<bucket>` destination. For a non-recursive upload, declare the bucket under `[storage.buckets.<name>]` in the config and run `supabase seed buckets --experimental`, or upload with `cp -r` instead.
- Recursive upload skips symlinks. Each file's key is `<destination>/<relative path>`. When the local directory already exists remotely, or the destination is a bare bucket, the directory's base name is nested under the destination.
- A single download fails with `failed to create file` if the local file already exists, and the destination must be a file path, not a directory. Pick a new local path, or remove the stale file first after the user agrees. A recursive download replaces existing local files without asking and nests the remote base name under an existing destination directory.
- Other `cp` flags: `--content-type`, `--cache-control`, and `-j`/`--jobs <n>` for parallel transfers.
- `cp` between two `ss:///` paths fails with "Copying between buckets is not supported", even inside the same bucket. To copy an object, download it, then upload it to the new key.
- `cp` between two local paths fails with "Unsupported operation". Use the shell's own `cp -r`; the error hint spells it that way but it is not a `supabase` command.
- No command accepts `https://` or `file://`. Download with `cp` and process the file locally.

## ls, mv, and rm

- `ls` is read-only. Without `-r` it lists one level; with `-r` it returns full object paths, and an empty bucket appears as `<bucket>/`. Use `ls` to confirm names and layout before any change.
- `mv` works only inside one bucket. Moving across buckets fails with "Moving between buckets is unsupported". To move across buckets, download with `cp -r` into a new empty local directory, run `ls -r` on the target prefix to check for existing keys (a recursive upload overwrites them), upload with `cp -r`, then run `ls -r` again to confirm every object sits at its expected key, since nesting can change keys. Only then ask the user to approve `rm` of the originals. At least one of the two paths must name an object path, not a bare bucket. A directory needs `-r`.
- `rm` of an object needs the full path. A bucket-only path, or a path ending in `/`, without `-r` fails with "You must specify -r flag to delete directories." `rm -r ss:///<bucket>` deletes every object in the bucket and then the bucket itself.
- Never run `rm -r` with no path. It deletes every object in every bucket, and the buckets. Always name the bucket and prefix.
- `rm` of an object that does not exist, without `-r`, exits 0 and writes `Object not found: <path>` to stderr. Check `deleted` in the JSON result and stderr before you report success. With `-r`, a missing path fails.
- `mv -r` of a prefix with no objects fails with `Object not found:` followed by the source path. Run `ls` to find the right prefix.

## Approval and read-only commands

- No approval on any target: `ls`, and `cp` downloads, which only read from Storage. A recursive download replaces existing local files, so use a new local directory or ask the user first.
- Changes: `cp` uploads, `mv`, and `rm`. On a hosted target, resolve the ref and inspect the affected paths with `ls -r` first. Show the user the exact command, the ref, the object paths, and the count, and get approval before you run the change. Do not rely on the confirmation error: it does not list the objects, and it does not appear when `SUPABASE_YES` is set. After approval, run it with `--remote=<ref>` and `--yes` added.
- `rm` is irreversible: there is no trash. Say so when you ask.
- A local `rm` also needs approval whenever the output format is not text (JSON, which is the default for agents), because there is no prompt to ask on. It fails with "Deleting objects needs confirmation, and a non-text output format has no prompt to ask on." Show the user the paths, then re-run with `--yes` added after they approve. In text mode it prompts per bucket instead. Local `cp` and `mv` need no approval.

## Gateway credentials

- The CLI talks to the Storage gateway with a service-role key. Never pass it on the command line.
- Local, legacy backend: the key comes from the project config (`auth.service_role_key`, or one derived from `auth.jwt_secret`). `SUPABASE_API_*` and `SUPABASE_AUTH_*` environment variables override the config. With the experimental stack backend, the key comes from the running stack.
- Hosted: the CLI uses `SUPABASE_AUTH_SERVICE_ROLE_KEY` if it is set in the shell. Otherwise it fetches the key from the Management API with an access token (`supabase login`, or `SUPABASE_ACCESS_TOKEN`) that is allowed to read project API keys. Never write a service-role key into a file, print it, or ask the user to paste a key or token into the conversation. The user sets it in their own environment or secret manager.

## When a command fails

- "must set the --experimental flag": add `--experimental` and run the same command once.
- `Error status 401` or `Error status 403` from the gateway: the key this run used was rejected. Check which source the target used: the shell's `SUPABASE_AUTH_SERVICE_ROLE_KEY`, the Management API fetch, the config, or the stack. On a local legacy-backend target, the config-derived keys may not match the running stack. Run `supabase status`, check `auth.jwt_secret`, and unset stale `SUPABASE_AUTH_*` or `SUPABASE_API_*` variables. If the config changed after the stack started, run `supabase stop` then `supabase start` once. On a hosted target, a shell key may belong to another project: ask the user to unset it so the CLI fetches the key, or to set the right one privately, and check that `--remote=<ref>` names the intended project. Do not restart in a loop.
- "Authorization failed for the access token and project ref pair": the token cannot read this project's API keys. A 401 means log in again with `supabase login`. A not-found body means the ref is wrong; ask the user for the right one. A forbidden body means the token lacks the project's API-key read scopes; ask the user to provide a token that has them in their own environment, never in the conversation. Do not retry unchanged.
- `failed to get api keys: ...`: the Management API was unreachable. Check the network, then run the command once more only after the cause is fixed.
- "Anon key not found.": the Management API returned neither an anon nor a service-role key. Confirm the project ref in `--remote=<ref>`, ask the user to run `supabase login` or provide a token that can read the project's API keys in their own environment, or to set `SUPABASE_AUTH_SERVICE_ROLE_KEY` there.
- `failed to execute http request: ...` on a local target: the Storage service is not reachable. Run `supabase status`. If a connection-refused error shows the stack is stopped, run `supabase start`. If the CLI says another process may be listening on the API port, run the `lsof` command it prints to see which process owns the port. If it is not this project's stack, ask the user before stopping it or changing `api.port` in the config.
- "Cannot find project ref. Have you run supabase link?": bare `--remote` on an unlinked checkout. Ask the user which project to use and pass `--remote=<ref>`.
- `Bucket not found` on a single upload: create the bucket. Add it under `[storage.buckets.<name>]` and run `supabase seed buckets --experimental`, with `--remote=<ref>` and approval for a hosted target. Or upload with `cp -r` to a path with a prefix.
- `Object not found` on a download or move: run `ls` on the parent prefix to find the real name, then fix the path.
- A failed or partial `cp -r` or `mv -r`: find what landed. For an upload or move, run `ls -r` on the destination. For a download, list the local directory with `find <dir>`. Then transfer only the missing files with single-object `cp`, which does not overwrite. Do not re-run a recursive upload unless the user agrees: it replaces destination objects that exist or changed since.
- Experimental stack backend only: "No stack is registered for this project" means run `supabase start`. "Storage is disabled for this stack" means enable `storage.enabled` in the config, then run `supabase start` without `--exclude storage`. A gateway 502 or 503 means run `supabase logs --service storage`, then `supabase stack restart` once.

## Reading results

- In JSON mode, `cp` returns `uploaded` and `downloaded` lists of `{ from, to }`; only the list for the direction that ran is filled. `ls` returns `paths`. `mv` returns `message`, or `message` and `moved` (a count) for `-r`. `rm` returns `deleted` and `buckets_deleted`.
- Read `uploaded` after an upload and `downloaded` after a download. If that list is empty, nothing was transferred: explain why instead of reporting success.
- Local files are never changed by `ls`, `mv`, or `rm`. `cp` downloads write local files.

## Examples

```bash
supabase storage ls --experimental
supabase storage ls ss:///<bucket>/<prefix>/ -r --experimental
supabase storage cp ./<file> ss:///<bucket>/<prefix>/<file-name> --experimental
supabase storage cp -r ./<dir> ss:///<bucket>/<prefix>/ --experimental
supabase storage cp ss:///<bucket>/<prefix>/<object> ./<file> --experimental
supabase storage cp -r ss:///<bucket>/<prefix>/ ./<dir> --experimental
supabase storage mv ss:///<bucket>/<old-key> ss:///<bucket>/<new-key> --experimental
supabase storage ls ss:///<bucket>/ --remote=<ref> --experimental
```
