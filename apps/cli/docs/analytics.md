# CLI Analytics

This document describes the CLI analytics path: PostHog event capture, command-scoped analytics
context, identity stitching, and group analytics.

For tracing and monitoring, see [tracing-monitoring.md](./tracing-monitoring.md).

For where CLI-owned global state lives, including telemetry state under `SUPABASE_HOME`, see
[supabase-home.md](./supabase-home.md).

## Purpose

Analytics answers product questions such as:

- which CLI commands are being used
- which flags are commonly supplied
- which milestone actions were completed
- which linked projects or organizations are active
- whether usage came from a human terminal, CI, or known agent tool

This path is event-based and is owned by the PostHog-facing `Analytics` service in
[`src/shared/telemetry/analytics.service.ts`](../src/shared/telemetry/analytics.service.ts),
implemented for the CLI by
[`src/telemetry/analytics.layer.ts`](../src/telemetry/analytics.layer.ts).

It is intentionally separate from the span-based tracing path.

## Command-Scoped Context

The analytics path uses an Effect V4-style scoped context rather than trying to model events as a
span tree.

The core pieces are:

- `CurrentAnalyticsContext`
- `withAnalyticsContext(...)`
- `withCommandTelemetry(...)`

`CurrentAnalyticsContext` is a `Context.Reference` that carries the current analytics context
for the running effect scope.

[`withCommandTelemetry(...)`](../src/telemetry/command-telemetry.ts) wraps command handlers and
installs the command span plus the per-invocation analytics context:

- `command_run_id`
- `command`
- `flags`

That same context is then inherited by milestone events captured inside the command handler, which
lets one CLI invocation share a single `command_run_id`.

The wrapper also rejects the removed global `--create-ticket` flag (with any value) before the
handler runs. The rejection happens inside the instrumented region, so it still emits
`cli_command_executed` with an `error_fingerprint` ending in `:removed_flag`. A command that fails
earlier, such as on a missing credential in its runtime layer, or that shows help, reports that
instead.

A runtime layer is acquired before the handler, outside this wrapper. When acquisition fails,
`recordFailureBeforeHandler` sends the command's `cli_command_executed` with the same context, so
a run that stops at a missing access token still names its command and has its own
`command_run_id`. Two places do this:

- The command executor, for its command's required layer. It has the command's parsed flags and
  declarations, so flags are recorded as on the normal path.
- `managementApiRuntimeLayer`, for the commands that provide it themselves. It has no parsed
  flags or declarations, so it reads flag names from the arguments: a short flag the command
  declares, or a flag that takes a value, can be recorded wrongly. The command's own flags have
  their values redacted. The project flags and safe global flags (`--project-ref`, `--debug`,
  `-o`) are recorded verbatim, as on the normal path.

Other acquisition failures send nothing. That includes a completion layer that fails for an
executor command (settings and profile errors, such as an invalid `SUPABASE_API_MAX_RETRIES`),
a layer merged beside `managementApiRuntimeLayer` (`pull`, `config pull`,
`encryption update-root-key`), and runtime layers a command builds itself, such as
`bootstrapRuntimeLayer`. A missing or invalid access token fails in the platform API layer, so it
is recorded for executor commands and for commands that provide `managementApiRuntimeLayer`, but
not for `bootstrap`. `duration_ms` on the event does not include the acquisition, as on every
other run.

This is a measurement break for failure series: older clients sent no event for these runs, so
failure counts and rates rise even if nothing else changed, most of all for
`tag:AccessTokenRequiredError`. Segment comparisons by whether the client includes this change.

## Event Model

The primary analytics event is:

- `cli_command_executed`

It is emitted once per handled command invocation and includes:

- `command`
- `flags`
- `exit_code`
- `duration_ms`
- `output_format`
- `config_format` (`toml`, `json` or `jsonc`) once the command reads the project's config file,
  set on success and on failure, including when the file fails to parse. Commands that never read
  the project config, and projects without one, omit it
- `convert_target` (`toml` or `jsonc`) on `config convert`, the format being written, from `--to`
  as soon as the command starts, on success and on failure
- `convert_reason` (`editor`, `third-party-tool`, `older-cli`, `ci-or-deploy`, `ai-agent`,
  `preference` or `other`) on `config convert --to toml`, from `--reason` or the interactive
  prompt, which is not shown when telemetry is opted out; omitted when the user skips
- `convert_moved_comment_count` (number) on `config convert` after a conversion renders, in either
  direction, counting comments that could not keep their place and moved to a nearby line

Failed invocations (`exit_code != 0`) handled by the TS shells also carry a
sanitized error classification:

- `error_kind`
- `error_category`
- `error_fingerprint`
- `has_suggestion`
- `suggestion_type`
- `suggested_command` (only when the remediation is an allowlisted command)
- `config_key` (only on `invalid_config` failures from config resolution: the failing config key
  path, such as `inbucket` or `auth.email.smtp.port`, comma-joined when several removed keys fail;
  keys only, never values, file paths or user-chosen names, which collapse to their nearest known
  parent key)

Apart from `config_key`, these values come exclusively from the closed taxonomy in
`src/shared/telemetry/error-actionability.ts` — never from raw error text —
and the KPI query semantics (strict recovery, repeat errors, internal/unknown
bug rate) are documented there in `CliErrorActionabilityMetricDefinitions`.
A `workflow` property is reserved in the catalog but not emitted yet.

Not every failure is classified: events from CLI versions before these fields
existed never carry them. KPI queries therefore scope to
`error_kind IS NOT NULL`, and the `classificationCoverage` metric definition
reports the classified share of failures so the covered fraction is explicit
rather than assumed.

Local-runtime commands also carry properties that split error rates by runtime:

- `stack_backend` (`legacy` or `stack`) on commands routed by `experimental.stack.enabled`; see
  [backend selection](stack-commands.md)
- `stack_runtime` (`docker`, `podman`, or `native`): the runtime of the stack a stack-backend
  command looked up, which for `--remote=<url>` may be the project stack even when the URL targets
  another database
- `orioledb` (boolean) once the command resolves local database config, `true` when the project
  selects an OrioleDB image (`db.orioledb_version` on a 15/17 project). It describes local config
  only; for `--remote` targets it says nothing about the remote database
- `serve_end_reason` on the Docker-runtime `functions serve`, set once its final outcome is known:
  `signal` (the CLI received a shutdown signal), `container_stopped` (an external supervisor
  stopped the Edge Runtime container, e.g. `supabase stop`), `container_exited` (the container
  exited on its own with code 0), `container_removed` (the container disappeared), or
  `container_crashed` (the container exited with a crash code, which also fails the command). A
  restart records nothing; only the final end does
- `edge_runtime_exit_code` (number) alongside `serve_end_reason` when the container's exit code is
  known: its stop code for `container_stopped`, `0` for `container_exited`, its crash code for
  `container_crashed`

`skill display` records `skill_topic` on success: the canonical topic it printed (`overview`,
growing with the topic registry), never the raw input.

`help search` records the outcome of a search once it has ranked commands, never the task words,
matched terms or returned commands, and nothing when it fails before searching (such as an
out-of-range `--limit`):

- `search_result_count` (number): how many matches it returned, from 0 to `--limit`
- `search_confident` (boolean): whether it was confident of its first match, as `confident` in the
  JSON result

Native CLI events record only explicitly supplied flags, not defaults. A flag's long spelling and
parser-declared short aliases share one canonical key, even if more than one spelling is supplied
in the same invocation. Value disclosure is unchanged: free-form inputs stay redacted, and
booleans, telemetry-approved choices, flags annotated with `RecordTelemetryValue`, and target
metadata follow their existing rules.

This is a measurement break for flag-usage series: older native events excluded some short
spellings, so counts for those flags can rise even if usage has not changed. Segment comparisons
by whether the client includes this change. Historical events are not backfilled.

Current milestone events include:

- `cli_login_completed`, with `login_method` while `SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true:
  `browser` (the terminal prompt), `token` (`--token`, `SUPABASE_ACCESS_TOKEN` or piped stdin) or
  `relay` (`--session` with `--code`)
- `cli_project_linked`
- `cli_stack_started`
- `cli_upgrade_suggested`

## Relay Login Flag

The CLI reads one feature flag, `relay-login-link`, and only where a logged-out agent is stuck: at
the sign-up hint's not-logged-in errors and at `supabase login` with no terminal and no token. It
is read only when `SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true, and never in CI or with telemetry
off. A command that never hits one of those login walls never reads it. The answer is cached per
device for 24 hours; see [supabase-home.md](./supabase-home.md).

Each process that reads the flag sends one `$feature_flag_called` event, on cached reads too:

- `$feature_flag`: `relay-login-link`
- `$feature_flag_response` and `$feature/relay-login-link`: `control` or `relay`; omitted when the
  read got neither
- `source`: `network` when the read asked for the flag, `cache` when the cached answer was used
- `entry_point`: `hint` or `login_error`, the place that read it

`relay_login_arm` is added to every event the CLI captures in a run that knows the device's arm,
while `SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true:

- `control` or `relay` after a read in the same run, and on later runs while the cached answer is
  fresh, whoever runs them. A person finishing the login in their own terminal reports the arm the
  agent was given.
- `unassigned` on the rest of a run whose read got neither answer. Nothing is cached, so later
  runs omit it.

Reporting the arm reads the cache file only. No event asks for flags.

`login_session_id` is the relay login session: the `session_id` in the login link and the
`--session` value. It is not `$session_id`, the telemetry session. While
`SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true, it is added to the events of:

- the run that issues the link, from the moment the link exists. That run's exposure event is
  sent before then and omits it.
- a `supabase login --session <id> --code <code>` run on the machine that saved the link's key,
  whether the code is accepted or not: its `cli_command_executed`, and `cli_login_completed` when
  the login succeeds.

An ID with no saved key on this machine is omitted, so a mistyped `--session` value is never sent.
The private key, the access token and the `--code` value are never sent.

When the hint reads the flag for a not-logged-in error that is recorded as the command's failure,
from its handler or its runtime layer, the read happens before `cli_command_executed` is sent, so
that event carries `relay_login_arm` and the exposure event carries the command. A failure that
is not recorded, such as `bootstrap`'s missing access token, sends no `cli_command_executed`, and
its exposure event names no command.

## Shared Properties and Identity

The analytics layer attaches a base set of properties to every PostHog event:

- `platform: "cli"`
- `schema_version`
- `device_id`
- `$session_id`
- `is_first_run`
- `is_tty`
- `is_ci`
- `is_agent`
- `agent_name` (the detected agent, such as `claude`, `codex`, or `cursor_cli`; only when
  `is_agent` is true)
- `is_eval` (true when `SUPABASE_EVAL` is `1` or `true`, so automated evaluation runs can be
  excluded from usage metrics)
- `env_signals` (allowlisted agent and terminal environment variables, when any are set)
- `os`
- `arch`
- `cli_version`

Identity is resolved from `SUPABASE_HOME/telemetry.json`:

- `device_id` is the anonymous CLI device identity
- `$session_id` is the current CLI session grouping identifier
- `distinct_id` is optional and is used when the CLI knows the authenticated user identity

At login time, if the auth response includes a `user_id`, the CLI can:

- `alias(device_id -> user_id)`, for the first identity a device sees
- persist `distinct_id`

The CLI does not call `identify()`.

That stitching is intentionally best-effort. The current token format is opaque, so the CLI does
not derive the user ID locally from the stored token.

## Group Analytics

When a project is linked, the CLI can also attach PostHog groups for:

- `organization`
- `project`

The linked project snapshot cached in `supabase/.temp/linked-project.json` includes organization
and project metadata used for this purpose (stack-mode projects read `supabase/.link.json`
instead), while the user-level telemetry state remains in `SUPABASE_HOME/telemetry.json`.

During `supabase link`, the CLI:

- refreshes linked project metadata
- calls `groupIdentify()` for organization and project, with the organization slug as the only
  group property. The project name is user-chosen and is never sent.
- emits `cli_project_linked`
- uses scoped analytics context so later captures in the same invocation can reuse those groups

For later commands, `cli_command_executed`, `cli_upgrade_suggested` and the relay-login exposure
event sent after a missing-login failure take their project group from the project a failure
names, then the project the command resolved as its target (a project flag, or a database URL on
a hosted Supabase host), then the cached linked project state. The organization is added only
when the cached linked project is that project. Events captured while a command is still running
use the cached linked project state. So do local runs, database URLs the CLI reads no project
from and `db diff --from/--to`, even when the command acted on something else.

From a database URL the CLI sends the project ref and nothing else. The URL, its password, host
and user are never sent, and the flag's value is recorded as `<redacted>`. The ref is read only
from a hosted Supabase host under a built-in profile, so a self-hosted or third-party database is
never identified.

## Consent and State

Analytics follows the shared CLI telemetry consent model:

- telemetry state is stored under `SUPABASE_HOME/telemetry.json`
- project `supabase/config.*` does not store telemetry consent
- repo-local `.supabase/` does not store telemetry consent
- environment overrides can still disable telemetry in CI or sandboxed runs, primarily
  `SUPABASE_TELEMETRY_DISABLED=1`

The CLI also honors `DO_NOT_TRACK=1` as a broader system-level opt-out signal.

The telemetry commands:

- `supabase telemetry enable`
- `supabase telemetry disable`
- `supabase telemetry status`

read and update that same `telemetry.json` file.

A `telemetry.json` that cannot be read or decoded is treated as an opt-out, and
`supabase telemetry disable` sends no event of its own.

On the first interactive run the CLI prints the telemetry notice and sends nothing in that
invocation, so `is_first_run` is only true on events from non-interactive first runs. If
that first `telemetry.json` cannot be saved, a warning on stderr replaces the notice, and interactive
runs keep sending nothing until it can be.

## Comparison: Vercel CLI

This layout is intentionally similar to the Vercel CLI in one important way: telemetry consent is
treated as global CLI state, not project config.

Vercel persists telemetry choice in a user-level global config file rather than `vercel.json`.
The Supabase CLI follows the same high-level rule:

- telemetry choice belongs under `SUPABASE_HOME`
- telemetry choice does not belong in repo-local project config

The main difference is storage shape.

Vercel stores a simple `telemetry.enabled` flag inside its broader global config. The Supabase CLI
uses a dedicated `telemetry.json` file because analytics state also carries runtime-owned identity
and session fields such as:

- `device_id`
- `session_id`
- `session_last_active`
- optional `distinct_id`

That makes a dedicated telemetry file a better fit for the current CLI design than folding these
fields into a more generic global config structure.

For environment-based opt-out, the Supabase CLI follows the same naming convention as Vercel:

- `SUPABASE_TELEMETRY_DISABLED=1`

## PostHog Role

PostHog is the product analytics sink for curated CLI events. It is not treated as a trace backend.

That means:

- analytics gets one or a few meaningful events per command
- traces remain in the tracing path

In short:

- tracing/monitoring: spans and observability
- analytics/PostHog: product events and usage analysis
