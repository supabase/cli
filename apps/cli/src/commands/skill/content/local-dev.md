Rules for the local Supabase stack: `start`, `status`, and `stop`. They take no target flags and only ever act on the local stack. Targeting, credentials, and the consent flow are in the overview.

## When to run each command

- Run `supabase status` first. It shows whether the stack is up and prints the connection values. A success exit means only that the database container is running and healthy. Stopped services are listed on stderr as `Stopped services: [...]` with exit 0. The list also names services that are disabled in the config or excluded, such as the pooler on a default project, and a restart never clears those, so ignore them. Report any listed service that is enabled and not excluded. Only after the user approves, run `supabase stop` and then `supabase start` once, with the same `--exclude` flags as the original `start`: a bare `start` brings back excluded services, which can fail on a taken port and roll the whole start back. If the original flags are unknown, ask the user. `start` on a running stack does not recreate stopped services.
- Run `supabase start` only when `status` reports that the stack is not running. On a running stack it prints that the stack is already running, then the status, and recreates nothing. When the containers exist but are stopped, `start` recovers them itself, so run `start` rather than `stop` first.
- The first `start` pulls images and can take a while. Run it once and wait for it to exit. Do not interrupt it, and never run `start` in a loop or in parallel with `stop` or another `start` for the same project. A second lifecycle command waits for the first one to finish, then fails if the wait runs out.
- Run `supabase stop` only when the user asks or a recovery step below says so. `stop` keeps the database in a Docker volume, so the data survives the next `start`. `stop` acts on the stack for this project ID, which other checkouts of the same project, such as git worktrees, share: from a checkout that never started, it still stops a sibling's running stack.
- `stop --no-backup` deletes all local data volumes. `stop --all` stops every local Supabase project on the machine, including other checkouts. Run either one only after the user approves the exact command.
- Docker must be running. If a command reports that Docker is not running or not reachable, tell the user to start it. Do not retry until they confirm.

## Reading status

- Read connection values from `supabase status`. Do not guess ports or keys, and do not copy values from config files, because the effective ports can differ from the config.
- The values are `API_URL`, `REST_URL`, `GRAPHQL_URL`, `FUNCTIONS_URL`, `STORAGE_S3_URL`, `MCP_URL`, `DB_URL`, `STUDIO_URL`, `MAILPIT_URL`, `PUBLISHABLE_KEY`, `SECRET_KEY`, `ANON_KEY`, `SERVICE_ROLE_KEY`, `JWT_SECRET`, and the `S3_PROTOCOL_*` credentials. A service endpoint for an excluded or disabled service is omitted; that is not an error. A missing key or credential is only unavailable: diagnose an outage from the exit status, the error, and `Stopped services`, not from missing values.
- For `KEY=value` lines to load into an environment, run `supabase status -o env`. With the experimental stack backend, `-o` is rejected: use `supabase status --env --output-format text` for dotenv lines, or `--env --output-format json` for the flat map. Plain `--output-format json` returns the full report. Detected agents get JSON by default. The overview covers the JSON error envelope.
- `DB_URL` is the local Postgres URL. Use it only for the local database. For SQL, `supabase db query` already targets the local stack, as in the `db-query` topic.

## When status fails

- `StatusDbInspectError` with a missing-container detail means the database container does not exist: the stack was never started, was stopped, or was rolled back. Match the detail case-insensitively against "no such container", "no such object" (Docker), or "no container with name or ID" (Podman). Run `supabase start` once, then `supabase status`. With any other detail, Docker is likely not running or not reachable: tell the user to start it, and do not retry until they confirm.
- `StatusDbNotRunningError` ("<container> container is not running") means the stack exists but is stopped or crashed. `status` gives no suggestion here. Run `supabase start` once. If `start` fails with the same message and a suggestion to run `supabase stop` and then `supabase start`, follow it in that order. The stop removes all of the project's containers, and the data stays in the volume.
- `StatusDbNotReadyError` ("<container> container is not ready: <health>") means the database container is running but not ready. If a `start` is still in progress, wait for it to finish, then run `supabase status` once more. If none is running, or it is still unhealthy, report the container name and reason to the user. Do not restart the stack.
- A config error names the key that failed to load. Fix that value, or ask the user, then run the command again. Do not delete the `supabase/` directory or the config file.

## When start fails

- `start` rolls back what it created on any failure, so you can fix the cause and run `start` again. Read the error first. Never re-run it unchanged.
- "port is already allocated" names the host port. Something else is bound to it, often another local Supabase project. Run `docker ps` to see which container owns the port. Offer the user a different port for this project, whoever owns it: set that service's `port` in the project config file and run `start` once. If the user instead approves stopping the other Supabase project, read its ID from the container's `com.supabase.cli.project` label (`docker ps --format '{{.Names}} {{.Label "com.supabase.cli.project"}}'`) and run `supabase stop --project-id <id>`, or run `supabase stop` from that project's checkout. Never use `stop --all` for this.
- A health-check timeout lists each container that stayed unhealthy with its reason, and may add a suggestion. Follow the suggestion if there is one. Otherwise report the container names and reasons to the user, and do not re-run `start` unchanged. `--ignore-health-check` turns the failure into a warning and exits 0 with a broken service. Never add it to hide a failure.
- A lifecycle-lock message means another `start` or `stop` for the project is still running. Wait for it. Do not start a second one.
- After a failed `start`, `supabase status` may report no running stack. That is expected after rollback. Fix the cause, then run `supabase start` once.

## Experimental stack backend

- The user can opt in to a different local runtime with `SUPABASE_EXPERIMENTAL_STACK_ENABLED=1` or `enabled = true` under `[experimental.stack]` in the project config. Never turn it on yourself. If `start` prints a suggestion to switch, tell the user and ask before changing any config. Detect it by checking whether the `supabase stack` command group exists.
- With the backend on, `start`, `status`, and `stop` become aliases of `supabase stack start`, `status`, and `stop`. The same three rules apply, except that a `status` exit 0 does not prove the stack is running (see below): `status` first, `start` once, `stop` only when asked or when a recovery step below says so.
- Ports are picked automatically, so port conflicts are rare. Read the real ports from `status`. A start that fails on a contested port names the config setting to change.
- `status` with no stack reports `ExperimentalStackStatusError` ("No managed stack exists for the selected project") and the suggestion to start one. Run `supabase start` once. A stopped stack keeps its saved definition, so `status` can also exit 0 with `owner` `unavailable` (text: "The stack owner is not running"). Read `owner`, `lifecycle` and `readiness` in the report, and run `supabase start` once when `owner` is unavailable, the lifecycle is stopped, or `readiness` is `stopped`. The last case is a stack with only its database running, for example after `supabase db start`; if `start` then reports a partial lifecycle state, follow the rule below.
- `stop` keeps the data. With no stack it succeeds and reports that none was found. `stop --all` stops every readable managed stack, so get the user's approval first.
- "The stack is in a partial lifecycle state" means the stack is half stopped. Run `supabase stop`, then `supabase start`, as the suggestion says.
- "The saved stack cannot adopt these changes" means the config changed in a way the existing stack cannot take. Follow the suggestion. A stop followed by a start applies new ports and keeps the data. Reverting the config keeps the stack and its data too. The destroy variant permanently deletes local database data, so never run `supabase stack destroy` or `supabase stack prune` without the user's approval.
- Stack-only flags such as `--stack`, `--runtime`, and `--eager` are not available without the backend. `--exclude` exists on both backends, but its values differ (legacy: container keys; stack: capabilities). Check `supabase start --help` before using it, and `supabase stack start --help` for the stack-only flags.

## Examples

```bash
supabase status
supabase start
supabase status -o env
supabase stop
supabase start --exclude <service>
```

For the last example, set `<service>` to a value listed by `supabase start --help`: a container name on the legacy backend, or a capability name with the experimental stack backend.
