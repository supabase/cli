Use `supabase storage` to list, copy, move, and delete Storage objects. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## Before you run anything

- Every `storage` subcommand needs `--experimental` (or `SUPABASE_EXPERIMENTAL=1` in the environment). Without it the command fails with "must set the --experimental flag to run this command", and `--help` does not mention this. Add the flag to every command, including reads.
- Storage commands act on the local stack unless `--remote` is passed. Local commands need the running stack, as in the overview.
- Each run prints `Target: ...` on stderr. Check it before you trust the result.

## Paths

- Object paths are `ss:///<bucket>/<prefix>`: three slashes, then the bucket. `ss:///` alone is the root and lists buckets.
- Write three slashes. `ls`, `mv`, and `rm` reject other forms with "URL must match pattern ss:///bucket/[prefix]". `cp` does not: with two slashes, `ss://<bucket>/<path>` is accepted and the first segment of `<path>` is used as the bucket, so the copy silently targets the wrong bucket. Check the slashes before every `cp`.
- A local path has no scheme. Relative paths resolve against the current directory. A local path whose first segment contains a colon must be written `./<name>:...`, or the colon is read as a scheme.
- Directory-like prefixes end in `/` in `ls` output.

## cp: upload, download, and what it cannot do

- Direction comes from which side is `ss:///`. A local source and an `ss:///` destination is an upload. An `ss:///` source and a local destination is a download. Nothing else is supported.
- Upload and download of a single object work without `-r`. A directory or prefix needs `-r`/`--recursive`.
- Single-object upload does not overwrite. If the object already exists, it fails with the gateway's duplicate error. Pick a new key, or `rm` the object first after the user agrees. A recursive upload overwrites existing objects under the destination.
- A single upload needs the bucket to exist. If the destination prefix is empty or ends in `/`, the local file name is appended to the key.
- A recursive upload creates a missing bucket only when the destination has a path after the bucket (`ss:///<bucket>/<prefix>/`). A bare `ss:///<bucket>` destination fails when the bucket is missing. Either use a prefix, or declare the bucket under `[storage.buckets.<name>]` in the config and run `supabase seed buckets --experimental`.
- Recursive upload skips symlinks. When the local directory already exists remotely, or the destination is a bare bucket, the directory's base name is nested under the destination. Run `ls` first if the layout matters.
- A single download fails with `failed to create file` if the local file already exists, and the destination must be a file path, not a directory. Pick a new local path, or remove the stale file first after the user agrees. A recursive download overwrites existing local files and nests the remote base name under an existing destination directory.
- Other flags on `cp`: `--content-type` (auto-detected by default), `--cache-control` (default `max-age=3600`), `-j`/`--jobs <n>` for parallel transfers (default 1).
- `cp` between two `ss:///` paths fails with "Copying between buckets is not supported", even inside the same bucket. To copy an object, download it, then upload it to the new key.
- `cp` between two local paths fails with "Unsupported operation". Use the shell's own `cp -r`, which is not a `supabase` command, even though the error hint spells it that way.
- `ls`, `mv`, `rm`, and `cp` accept no other scheme (`https://`, `file://`). Download with `cp` and process the file locally.

## ls, mv, and rm

- `ls` is read-only. Without `-r` it lists one level; with `-r` it returns full object paths, and an empty bucket appears as `<bucket>/`. Use `ls` to confirm names and layout before any change.
- `mv` works only inside one bucket. Moving across buckets fails with "Moving between buckets is unsupported". Move across buckets by downloading with `cp -r`, uploading with `cp -r`, then removing the originals with `rm` after the user agrees. At least one of the two paths must name an object path, not a bare bucket. A directory needs `-r`.
- `rm` of an object needs the full path. A bucket-only path, or a path ending in `/`, without `-r` fails with "You must specify -r flag to delete directories." `rm -r ss:///<bucket>` deletes every object in the bucket and then the bucket itself.
- Never run `rm -r` with no path. It deletes every object in every bucket, and the buckets. Always name the bucket and prefix.
- A missing object on `rm` is not an error. The command exits 0 and writes `Object not found: <path>` to stderr. Check `deleted` in the JSON result before you report success.
- A missing prefix on `mv -r` fails with `Object not found: <src>/`. Run `ls` to find the right prefix.

## Approval and read-only commands

- Read-only: `ls`, and `cp` downloads. They need no approval on a local or hosted target.
- Changes: `cp` uploads, `mv`, and `rm`. On a hosted target (`--remote`), each fails on its first run with "Confirmation required" and changes nothing. The error does not repeat which objects will change. Show the user the exact command, the resolved target, and the object paths (for `rm -r` and `mv -r`, run `ls -r` on the path first and show the count), then ask.
- Only after the user approves, re-run the same command with `--remote=<ref>` for the exact approved ref and `--yes` added. If it succeeds, it is done; never repeat it.
- Treat `rm` as irreversible: there is no trash, and `rm -r` of a bucket removes the bucket. Say so when you ask.
- A local `rm` needs approval too when an agent is detected, because there is no prompt to ask on. It fails with "Deleting objects needs confirmation, and a non-text output format has no prompt to ask on." Show the user the paths, then re-run with `--yes` added after they approve. Local `cp` and `mv` need no approval.
- If `SUPABASE_YES=1` is exported in the shell, hosted changes run without a confirmation error. Ask the user before any hosted upload, move, or delete in that case.

## Gateway credentials

- The CLI talks to the Storage API gateway with a service-role key. You never pass it on the command line.
- Local: the key comes from the project config (`auth.service_role_key`, or one derived from `auth.jwt_secret`), or from the running stack. `SUPABASE_API_*` and `SUPABASE_AUTH_*` environment variables override the config.
- Hosted: the CLI uses `SUPABASE_AUTH_SERVICE_ROLE_KEY` if it is set in the shell. Otherwise it fetches the key from the Management API with an access token (`supabase login`, or `SUPABASE_ACCESS_TOKEN`) that is allowed to read project API keys. Never write a service-role key into a file or show it to the user.
- Other `[remotes.*]` config blocks can apply when `--remote` matches them. The CLI prints `Loading config override: [remotes.<name>]` when one does.

## When a command fails

- "must set the --experimental flag": add `--experimental` and run the same command once.
- `Error status 401` or `Error status 403` from the gateway on a local target: the keys derived from config do not match the running stack. Run `supabase status`. Check `auth.jwt_secret` in the config, and unset any stale `SUPABASE_AUTH_*` or `SUPABASE_API_*` variables in the shell. If the config changed after the stack started, run `supabase stop` then `supabase start` once. Do not restart in a loop.
- `Error status 401` or `Error status 403` on a hosted target: the `SUPABASE_AUTH_SERVICE_ROLE_KEY` in the shell does not belong to this project. Unset it so the CLI fetches the key, or ask the user for the right key. Check that `--remote=<ref>` names the project you intended.
- "Authorization failed for the access token and project ref pair": the token cannot read this project's API keys. A 401 means log in again with `supabase login`. A not-found body means the ref is wrong; ask the user for the right one. A forbidden body means the token lacks the project's API-key read scopes; ask the user for a token that has them. Do not retry unchanged.
- `failed to get api keys: ...`: the Management API was unreachable. Check the network, then run the command once more only after the cause is fixed.
- "Anon key not found.": the Management API returned no usable key for the project, even when the service-role key is what is missing. Ask the user to check the project's API keys in the dashboard, or to supply `SUPABASE_AUTH_SERVICE_ROLE_KEY`.
- `failed to execute http request: ...` on a local target: the Storage service is not reachable. Run `supabase status`. If a connection-refused error shows the stack is stopped, run `supabase start`. If the CLI says another process may be listening on the API port, run the `lsof` command it prints, stop the conflicting process, or set a different `api.port` in the config.
- "Cannot find project ref. Have you run supabase link?": bare `--remote` on an unlinked checkout. Ask the user which project to use and pass `--remote=<ref>`.
- `Bucket not found` on a single upload: create the bucket. Add it under `[storage.buckets.<name>]` and run `supabase seed buckets --experimental`, with `--remote=<ref>` and approval for a hosted target. Or upload with `cp -r` to a path with a prefix.
- `Object not found` on a download or move: run `ls` on the parent prefix to find the real name, then fix the path.
- A failed or partial `cp -r` or `mv -r`: run `ls -r` on the destination to see what landed, then re-run only the missing part. Recursive uploads overwrite, so they are safe to run again once the cause is fixed.
- A stack error such as "No stack is registered for this project": run `supabase start`. "Storage is disabled for this stack": enable `storage.enabled` in the config, then run `supabase start` without `--exclude storage`.

## Reading results

- In JSON mode, `cp` returns `uploaded` and `downloaded` lists of `{ from, to }`. `ls` returns `paths`. `mv` returns `message`, or `message` and `moved` (a count) for `-r`. `rm` returns `deleted` and `buckets_deleted`.
- An empty list means nothing was transferred. Treat that as a failure to explain, not as success.
- Local files are never changed by `ls`, `mv`, or `rm`. `cp` downloads write local files.

## Examples

```bash
supabase storage ls --experimental
supabase storage ls ss:///<bucket>/<prefix>/ -r --experimental
supabase storage cp ./<file> ss:///<bucket>/<prefix>/ --experimental
supabase storage cp -r ./<dir> ss:///<bucket>/<prefix>/ --experimental
supabase storage cp ss:///<bucket>/<prefix>/<object> ./<file> --experimental
supabase storage cp -r ss:///<bucket>/<prefix>/ ./<dir> --experimental
supabase storage mv ss:///<bucket>/<old-key> ss:///<bucket>/<new-key> --experimental
supabase storage ls ss:///<bucket>/ --remote=<ref> --experimental
```
