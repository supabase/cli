Use this topic for Edge Functions: creating, serving, deploying, and downloading them. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## Where things run

- `functions new` and `functions serve` are local only. They never take `--remote` and never need approval.
- `functions deploy` and `functions download` are hosted only. They use the linked project, or the one named with `--remote=<ref|branch>`. Deploy changes the hosted project and needs approval (see Deploying). Download only reads the hosted project.
- Functions live in `supabase/functions/<name>/index.ts`. A name must start with a letter and contain only letters, digits, `_`, and `-`.

## Creating a function

- Run `supabase functions new <name>`. It writes `index.ts`, `deno.json`, and `.npmrc` in `supabase/functions/<name>/` and adds a `[functions.<name>]` entry to the config. If the entry exists already, it is left alone.
- `--auth` exists only on `functions new` and sets what the template checks: `apikey` (default, callers send an `apikey` header with the publishable key), `user` (also sets `verify_jwt = true`; callers send a user access token), or `none`. Pick it only when the user stated how callers authenticate. It cannot change an existing function.
- If it fails with "file already exists", the function exists: edit `index.ts` or choose another name. Do not delete the directory to make it succeed.
- If it rejects the name, fix the name to match the rule above and run the command again with it.

## Serving locally

`functions serve` runs in the foreground until it is stopped, so a plain tool call that waits for it never returns. Interrupting it before it is ready leaves a half-started runtime. `FunctionsServeStackError:lifecycle` has several causes (see "When something fails").

- Start it as a background process in your shell tool, or with `nohup supabase functions serve > "$LOG" 2>&1 &` where `LOG` is a log file outside the repository. Do not run it in the foreground and interrupt it after a timeout.
- Make sure the local stack is running first: run `supabase status`, and `supabase start` if it is stopped.
- Do not treat the first output as readiness. The legacy Docker backend prints "Setting up Edge Functions runtime..." on stderr and then streams the runtime logs. When using the experimental stack backend (`SUPABASE_EXPERIMENTAL_STACK=1`), it prints `Serving Functions at <url>`; with the `stream-json` format it emits a result event holding `instance_id` and `url`. Agents get `stream-json` by default there; JSON output is rejected.
- Confirm readiness by calling the function: `curl -i "<api-url>/functions/v1/<name>"` where the API URL comes from `supabase status`, with the header `apikey: <publishable key>` (the key is in `supabase status`; the default template expects it). An HTTP response of any status, even 401, shows the runtime is up. A connection error means it is not.
- It serves every function in `supabase/functions`. Positional function names are accepted but all functions are still served.
- The legacy backend watches the files and restarts the runtime after edits. The stack backend has no watcher: after editing a function, stop `serve` and start it again.
- To stop it, run `kill <pid>` (SIGTERM) on the serve process, not the shell that started it. The legacy backend prints `Stopped serving supabase/functions` and removes its container; the stack backend prints nothing on stop. Never use `kill -9`: it leaves the runtime behind. `supabase stop` also stops the runtime.
- Under the experimental stack backend, `--import-map`, `--inspect`, `--inspect-mode`, and `--inspect-main` are rejected with a flags error. Remove them.

## Secrets and environment

- Local serve reads `supabase/functions/.env` and `supabase/functions/<name>/.env`. `--env-file <path>` replaces both. After changing an env file, stop `serve` and start it again.
- Never put secrets in `index.ts`, the config, or a committed file. Use `Deno.env.get("NAME")` in the function.
- Hosted functions do not read local `.env` files. Set their secrets with `supabase secrets set NAME=<value>` or `supabase secrets set --env-file <path>`, which changes the hosted project and needs approval in the same way as deploy. `supabase secrets list` shows names.
- Deploy does not send secrets. If a deployed function reports a missing variable, show the user which names the code reads and ask before setting them. Never print secret values in your replies.

## Deploying to a hosted project

- Deploy is a hosted change. Unless approval is already present, the first run fails with "Confirmation required: Deploy N Function(s)". The error names the action and usually the target, not function names or flags. Nothing was deployed.
- Show the user the exact command, the project ref, and the function names (the directories in `supabase/functions`, or the ones you named), then ask. If the user named no project, ask which one.
- After the user approves, re-run the same command with `--yes` added and with `--remote=<ref>` instead of bare `--remote`. Keep the same function names and flags. If the run succeeds, it is done; never deploy twice.
- Without function names it deploys every function in `supabase/functions`. Name the functions the user asked for.
- Add `--no-verify-jwt` only when the user asks for a function that is public. It turns off the JWT check for what is deployed.
- `--prune` deletes hosted functions that are missing locally. Use it only when the user asked for it. The error gives only a count ("delete M Functions with --prune"), so before asking, compare `supabase functions list --remote=<ref>` with the directories in `supabase/functions` and show the user which functions would be deleted.
- Deploy bundles with Docker when it is available and falls back to server-side bundling when it is not. `--use-api` skips Docker. `--jobs` (parallel deploys) needs `--use-api`.
- `--import-map` points at an import map file. Otherwise each function's own `deno.json` is used.
- If a deploy fails after approval, read the error before anything else. If it is a bundling error, fix the code or the import and ask the user again before re-deploying. For credential errors, follow the overview. Never re-run unchanged.

## Downloading a function

- `supabase functions download <name>` writes the hosted source into `supabase/functions/<name>/`. Without a name it downloads all functions. It overwrites matching local files, so check `git status` first and commit or back up local edits.
- If unbundling with Docker fails, run `supabase functions download --use-api <name>`, which unbundles on the server.

## When something fails

- **`FunctionsServeStackError:lifecycle`.** Read the message:
  - "The local stack is not running." Run `supabase status`, then `supabase start`, then start `serve` again in the background.
  - "Standalone Functions instance ... is already active." Another serve or stack is holding the instance. Run `supabase stop`, then start `serve` again.
  - A Docker inspect error. Ask the user to start Docker.
- **"supabase start is not running." (legacy backend only).** Run `supabase start`, then start `serve` again.
- **A Docker connection error from `serve` or from a Docker-based download.** Ask the user to start Docker. For deploy and download, `--use-api` avoids it. Serve needs Docker.
- **`serve` exits right after starting.** Read its log file for the runtime error, usually a syntax error or a failed import in a function. Fix it, then start again.
- **A function returns 401.** Check the `withSupabase` auth option in the function's `index.ts` to see what it expects: an `apikey` header with the publishable key, or a user access token. Fix the caller. To make the function public, ask the user first, then edit `index.ts` or deploy with `--no-verify-jwt`. `functions new --auth` cannot change an existing function.
- **"Confirmation required".** See Deploying. This is the approval step, not a bug.
- **"Access token not provided" or a project-not-linked error.** Follow the Errors guidance in the overview; for bare `--remote` ask the user which project to use and pass `--remote=<ref>`.

## Examples

```bash
supabase functions new hello-world
supabase functions new hello-world --auth user
supabase functions serve --env-file supabase/functions/.env.local
supabase functions list --remote="$PROJECT_REF"
supabase functions deploy hello-world --remote="$PROJECT_REF"
supabase functions deploy --use-api --remote="$PROJECT_REF"
supabase functions download hello-world --remote="$PROJECT_REF"
supabase secrets set --env-file supabase/functions/.env.production --remote="$PROJECT_REF"
```

Set `PROJECT_REF` to the real project ref before running the hosted examples. The deploy and secrets commands need the approval flow above first.
