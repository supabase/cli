Use `supabase storage` to list, copy, move, and delete Storage objects. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## Before you run anything

- Every `storage` subcommand, reads included, needs `--experimental` (or `SUPABASE_EXPERIMENTAL=1`).
- Storage commands act on the local stack unless `--remote` is passed.
- Each run prints `Target: ...` on stderr. Check it before you trust the result.

## Paths

- Object paths are `ss:///<bucket>/<prefix>`: three slashes, then the bucket. `ss:///` alone is the root and lists buckets.
- Write three slashes. `ls`, `mv`, and `rm` reject other forms with "URL must match pattern ss:///bucket/[prefix]". `cp` accepts `ss://<bucket>/<path>` and uses the first segment of `<path>` as the bucket, silently targeting the wrong one.
- A local path has no scheme. Relative paths resolve against the current directory. A local path with a colon in its first segment must be written `./<name>:...`.

## cp: upload, download, and what it cannot do

- Direction comes from which side is `ss:///`. A local source and an `ss:///` destination is an upload. An `ss:///` source and a local destination is a download. Nothing else is supported.
- Upload and download of a single object work without `-r`. A directory or prefix needs `-r`/`--recursive`.
- Single-object upload does not overwrite. If the object already exists, it fails with the gateway's duplicate error. Pick a new key, or `rm` the object first after the user agrees. A recursive upload overwrites existing objects under the destination.
- A non-recursive upload uses the destination as the full object key and never appends the file name. Write `ss:///<bucket>/<prefix>/<file-name>`. The bucket must already exist.
- A recursive upload creates a missing bucket, including for a bare `ss:///<bucket>` destination. For one file, `cp -r ./<file> ss:///<bucket>` creates the bucket and writes `<bucket>/<file-name>`.
- Recursive upload skips symlinks. Each file's key is `<destination>/<relative path>`. When the destination's last segment already exists remotely (a prefix, or an existing bucket), the local directory's base name is nested under it; otherwise files go directly under the destination. `ss:///` always nests. Run `ls` first and confirm the keys afterwards.
- A single download fails with `failed to create file` if the local file already exists, and the destination must be a file path, not a directory. Pick a new local path, or remove the stale file first after the user agrees. A recursive download replaces existing local files without asking, so use a new local directory or ask the user first. It nests the remote base name under an existing destination directory.
- Other `cp` flags: `--content-type`, `--cache-control`, and `-j`/`--jobs <n>` for parallel transfers.
- `cp` between two `ss:///` paths fails with "Copying between buckets is not supported". To copy an object, download it, then upload it to the new key.
- `cp` between two local paths fails with "Unsupported operation". Use the shell's own `cp -r`; the error hint's `cp -r` is not a `supabase` command.
- No command accepts `https://` or `file://`.

## ls, mv, and rm

- `ls` is read-only. Without `-r` it lists one level; with `-r` it returns full object paths.
- `mv` works only inside one bucket. Moving across buckets fails with "Moving between buckets is unsupported". To move across buckets, download with `cp -r` from the source prefix (for a whole bucket, `ss:///<bucket>/`; a bare `ss:///<bucket>` also copies sibling buckets sharing the name prefix) into a new empty local directory, check the local tree, run `ls -r` on the target prefix, upload with `cp -r`, then `ls -r` again to confirm every key, since nesting can change them. This does not keep metadata: `Cache-Control` resets to `max-age=3600` unless you pass `--cache-control`, the content type is re-detected, and custom metadata is dropped. Check what matters before asking the user to approve `rm` of the originals. At least one path must name an object, not a bare bucket.
- `rm` of an object needs the full path. A bucket-only path, or a path ending in `/`, without `-r` fails with "You must specify -r flag to delete directories." `rm -r ss:///<bucket>`, with or without the trailing slash, deletes every object in the bucket and then the bucket itself.
- Never run `rm -r` with no path. It deletes every object in every bucket, and the buckets.
- `rm` of an object that does not exist, without `-r`, exits 0 and writes `Object not found: <path>` to stderr. Check `deleted` in the JSON result and stderr before you report success. With `-r`, a missing prefix fails; for a bucket, check `buckets_deleted`.

## Approval and read-only commands

- No approval on any target: `ls`, and `cp` downloads, which only read from Storage.
- Changes: `cp` uploads, `mv`, and `rm`. On a hosted target, resolve the ref and inspect the affected paths with `ls -r` first, using `ss:///<bucket>/` with the trailing slash, because `ss:///<bucket>` also matches other buckets that share the name prefix. Show the user the exact command, the ref, the object paths, and the count, and get approval before you run the change. Do not rely on the confirmation error: it does not list the objects, and it does not appear when `SUPABASE_YES` is set. After approval, run it with `--remote=<ref>` and `--yes` added.
- `rm` is irreversible: there is no trash.
- Local `rm` needs the same approval before the first run: show the user the paths. Do not rely on the confirmation error: it does not appear when `SUPABASE_YES` is set in the shell or in `supabase/.env`. Otherwise, in a non-text output format (the agent default), it fails with "Deleting objects needs confirmation..."; after approval, re-run with `--yes` added. Local `cp` and `mv` need no approval.

## Gateway credentials

- The CLI talks to the Storage gateway with a service-role key. Never pass it on the command line.
- Local, legacy backend: the key comes from the project config (`auth.service_role_key`, or one derived from `auth.jwt_secret`). `SUPABASE_API_*` and `SUPABASE_AUTH_*` environment variables override the config. With the experimental stack backend, the key comes from the running stack.
- Hosted: the CLI uses `SUPABASE_AUTH_SERVICE_ROLE_KEY` if it is set in the shell. Otherwise it fetches the key from the Management API with an access token (`supabase login`, or `SUPABASE_ACCESS_TOKEN`) that is allowed to read project API keys. Never write a service-role key into a file, print it, or ask the user to paste a key or token into the conversation.

## When a command fails

- "must set the --experimental flag": add `--experimental` and run the same command once.
- `Error status 401` or `Error status 403` from the gateway: the key this run used was rejected. Check which source the target used: the shell's `SUPABASE_AUTH_SERVICE_ROLE_KEY`, the Management API fetch, the config, or the stack. On a local legacy-backend target, the config-derived keys may not match the running stack. Run `supabase status`, check `auth.jwt_secret`, and unset stale `SUPABASE_AUTH_*` or `SUPABASE_API_*` variables. If the config changed after the stack started, run `supabase stop` then `supabase start` once. On a hosted target, a shell key may belong to another project: ask the user to unset it so the CLI fetches the key, or to set the right one privately, and check that `--remote=<ref>` names the intended project.
- "Authorization failed for the access token and project ref pair": the token cannot read this project's API keys. A 401 means the token was rejected: if `SUPABASE_ACCESS_TOKEN` is set it overrides the stored login, so ask the user to update or unset it in their environment; otherwise run `supabase login`. A not-found body means the ref is wrong; ask the user for the right one. A forbidden body means the token lacks the project's API-key read scopes; ask the user for a token with them, set in their own environment, never in the conversation. Do not retry unchanged.
- `failed to get api keys: ...`: the Management API was unreachable. Check the network, then run the command once more.
- "Anon key not found.": the Management API returned neither key. Confirm the ref in `--remote=<ref>`, then ask the user to run `supabase login` or provide a token that can read the project's API keys in their own environment, or to set `SUPABASE_AUTH_SERVICE_ROLE_KEY` there.
- `failed to execute http request: ...` on a local target: the Storage service is not reachable. Run `supabase status`. If a connection-refused error shows the stack is stopped, run `supabase start`. If the CLI says another process may be listening on the API port, run the `lsof` command it prints to find the owner; if it is not this project's stack, ask the user before stopping it or changing `api.port` in the config.
- "Cannot find project ref. Have you run supabase link?": bare `--remote` on an unlinked checkout. Ask the user which project to use and pass `--remote=<ref>`.
- `Bucket not found` on a single upload: re-run the same command with `-r` added; it creates the bucket and keeps the key. `supabase seed buckets --experimental` also works, but it applies every `[storage.buckets.*]` entry: it overwrites existing bucket properties, uploads each `objects_path` over matching objects, and prunes undeclared vector buckets (on hosted, analytics buckets too). Use it only if the user approves all of that.
- `Object not found` on a download or move: run `ls` on the parent prefix to find the real name, then fix the path.
- A failed or partial `cp -r` or `mv -r`: find what landed, then continue by kind. Upload: run `ls -r` on the destination and send the missing files with single-object `cp`, and compare the contents at keys that existed before the run, since they may hold old content. Re-upload those only after the user agrees, with `rm` first because a single `cp` does not overwrite. Move: run `ls -r` on source and destination and finish the rest with per-object `mv`. Download: a failed run leaves truncated files, so list them with `find <dir>` and re-download to fresh paths, or delete them after the user agrees. Do not re-run a recursive upload unless the user agrees: it overwrites existing objects.
- Experimental stack backend only: "No stack is registered for this project" means run `supabase start`. "Storage is disabled for this stack" means enable `storage.enabled` in the config, then, after asking the user, stop and start that stack with its `--stack` selector and without `--exclude storage` (`supabase stack stop`, `supabase stack start`). A gateway 502 or 503 means run the `supabase logs --service storage` and `supabase stack restart` suggestions as printed, with any `--stack` selector.

## Reading results

- In JSON mode, `cp` returns `uploaded` and `downloaded` lists of `{ from, to }`; only the list for the direction that ran is filled. `ls` returns `paths`. `mv` returns `message`, plus `moved` (a count) when `-r` falls back to moving objects one by one. `rm` returns `deleted` and `buckets_deleted`.
- Read `uploaded` after an upload and `downloaded` after a download. If that list is empty, nothing was transferred: explain why instead of reporting success.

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
