# Local stack commands

`supabase stack` manages local stacks with the new experimental runtime. It is unstable, its
command interface may change, and it is excluded from the CLI compatibility promise. It is
available when the `experimental.stack.enabled` feature flag is enabled and supports Docker, Podman, and
native runtimes.

Native PostgreSQL requires passwords for every role except `supabase_admin`. Its local bootstrap
and password-reconciliation connection uses that administrative role, so a native
`supabase_admin` connection is not password-checked.

Native pg_cron runs jobs in background workers, so a job body cannot contain its own `BEGIN` or
`COMMIT`. Jobs enforce the same `supautils` role policies as client sessions. Native databases
default `max_worker_processes` to 17 to leave room for those workers; `postgresql.conf`,
`ALTER SYSTEM`, and `[db.settings]` values take precedence.

| Command                   | Purpose                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- |
| `supabase stack destroy`  | Permanently delete stacks and their data.                                         |
| `supabase stack list`     | List persisted managed local stacks.                                              |
| `supabase stack prune`    | Destroy stacks whose project directory no longer exists.                          |
| `supabase stack install`  | Resolve and lock service versions, then download artifacts without a stack.       |
| `supabase stack update`   | Re-resolve locked service versions and rewrite `supabase/supabase.lock`.          |
| `supabase stack outdated` | Report which locked service versions `stack update` would change.                 |
| `supabase stack start`    | Create or resume the project's stack.                                             |
| `supabase stack status`   | Show identity, readiness, and drift, or export connection variables with `--env`. |
| `supabase stack logs`     | Print retained stack logs; `-f` streams new lines.                                |
| `supabase stack restart`  | Restart an existing stack using its saved effective configuration.                |
| `supabase stack stop`     | Stop a stack while retaining its data.                                            |

Use each command's `--help` for its available targeting and runtime options.

A new stack created with `--runtime auto` uses Docker when its daemon answers, otherwise Podman
when its engine answers, and otherwise native on Linux x64/arm64 and macOS arm64. On other
platforms without a reachable engine, the command fails and asks you to start Docker or Podman. The
selected runtime is saved with the stack and reused without probing; when auto selection skips
Docker, the command prints a notice saying so. To switch, destroy the stack or choose a different
`--stack` name. When an explicit `--runtime docker` or `--runtime podman`, or a saved container
stack, cannot reach its engine, the failure asks you to install or start it, and also suggests `--runtime native` for a new stack
on platforms that support native. Project stacks created by database commands, and shadow stacks
created without a project stack, use the same selection.

`supabase stack install` resolves the project's service versions into `supabase/supabase.lock`, the
same way `stack start` does, then downloads everything the lock pins for the chosen runtime without
creating or starting a stack. `--runtime native` downloads archives into the artifact cache; `docker`
and `podman` pull images; `auto` selects as `stack start` does. With `--frozen`, or with `CI` set
and an existing lock, a missing or out-of-date lock fails instead of being written. Artifacts that
are already present are skipped, so a second run reports everything as cached.

```sh
supabase stack install
supabase stack install --frozen --runtime native --output-format json
```

`supabase stack update [service...]` re-resolves the named services, or all of them, even when the
lock is fresh: an upstream version moves to its newest revision, `bundled` moves to the version this
CLI bundles, `linked` probes the linked project or branch again (this needs a login, like `supabase
link`), and an exact `-r<N>` pin stays. It prints the diff and rewrites the lock without
downloading anything; `CI` does not freeze it. `supabase stack outdated` is the read-only
counterpart: it reports each service's locked and would-be version without a lease, a write, or a
download, and reports a failed probe per row without failing. It reads only the lock and the
release host, so a hosted version that moved since `supabase link` appears after `stack update`.

```sh
supabase stack outdated
supabase stack update auth realtime
```

## Connection details after start

When the stack is ready, `supabase stack start` prints the API, REST, Functions,
database, Studio, MCP, and Mailpit URLs, the local publishable and secret keys, each service's
state, and the runtime. Ports are assigned per project, so read the MCP URL from this output rather
than assuming a default port. MCP is served at `<API_URL>/mcp`, present only when the shared API
listener is up and Studio is a composition member with an HTTP endpoint.
With `--output-format json`, start returns:

```json
{
  "id": "<stack id>",
  "runtime": "docker",
  "endpoints": {
    "database.sql": {
      "protocol": "tcp",
      "address": "127.0.0.1",
      "port": 54322,
      "url": "tcp://127.0.0.1:54322"
    }
  },
  "lazy_services": ["rest", "auth", "studio"],
  "env": {
    "API_URL": "http://127.0.0.1:54321",
    "DB_URL": "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
    "STUDIO_URL": "http://127.0.0.1:54323",
    "MCP_URL": "http://127.0.0.1:54321/mcp",
    "MAILPIT_URL": "http://127.0.0.1:54324",
    "PUBLISHABLE_KEY": "sb_publishable_...",
    "SECRET_KEY": "sb_secret_...",
    "ANON_KEY": "ey...",
    "SERVICE_ROLE_KEY": "ey..."
  },
  "message": ""
}
```

`endpoints` uses the same `service.endpoint` keys as `stack status`, with no synthetic entries.
`lazy_services` lists the services that start on their first request. `env` is the same connection
map `supabase stack status --env` exports, present on every success path; `stack status` (without
`--env`) returns the same `env` key, degrading to whatever is available when credentials or the
owner are unreachable. Plain `status` JSON `env` comes from saved bindings and can list values for
stopped or sleeping members, while `--env` requires a reachable owner and a running primary
database.

Starting a stopped stack whose project config moved an endpoint to a different port, or to and from
automatic, applies that change instead of failing: text output prints one line per changed endpoint,
for example `api: 54321 → 26199`, and JSON/stream-json output add an `endpoint_changes` array (each
entry naming the endpoint, the `endpoints` keys it moved in `keys`, and its `from`/`to` port) to the
success payload, present only when a change applied. A requested fixed port that is already taken
fails the start with the usual port conflict; the new port stays saved and the previous automatic
port is released, so starting again succeeds once the port is free. A PostgreSQL build, line or major that differs
from the one that initialized the data still fails, suggesting `supabase stack destroy`; only a new
revision of the same build reuses it. A changed port met by a stack whose owner is still
running fails with advice to run `supabase stack stop`, then `supabase stack start`.

## Exporting environment variables

```sh
supabase stack status --env --output-format text > .env.local
supabase status --env --override-name API_URL=NEXT_PUBLIC_SUPABASE_URL,ANON_KEY=NEXT_PUBLIC_SUPABASE_ANON_KEY
supabase stack status --env --output-format json
```

Each example requires the stack backend flag described below. `--env` exports the connection URLs
and credentials available from the observed composition; text mode emits dotenv assignments, and
JSON or stream-JSON mode emits a variable map. Values that are unavailable because a member is
stopped or unhealthy are omitted. Add `--output-format text` for an explicit dotenv file
regardless of automatic agent output detection; this is dotenv data, not a shell script, and values
are quoted so that sourcing the file performs no shell expansion. The exported variable set is
`API_URL`, `REST_URL`, `FUNCTIONS_URL`, `DB_URL`, `STUDIO_URL`, `MCP_URL`, `MAILPIT_URL`,
`PUBLISHABLE_KEY`, `SECRET_KEY`, `ANON_KEY`, and `SERVICE_ROLE_KEY`; `REST_URL` and
`FUNCTIONS_URL` are `<API_URL>/rest/v1` and `<API_URL>/functions/v1`, `MCP_URL` is `<API_URL>/mcp`,
whose port is assigned per project, and `DB_URL` uses the `postgres` role with the saved database
password, URI-encoded, and no query string. `start` and `status` text output shows only the
publishable and secret keys; `ANON_KEY` and `SERVICE_ROLE_KEY` appear only in JSON `env` and
`status --env`. `start` and `status` JSON/stream-JSON results include this same connection map
under `env`; `status --env` remains the dotenv/variable-map export, and `--override-name` only
applies there. `--override-name` accepts repeated or comma-separated `EXPORTED_VARIABLE=NAME`
entries, requires `--env`, and rejects unknown variables, invalid names, and collisions. The
DB-derived service-role JWT remains available when Auth is disabled; unavailable service URLs and
credentials are omitted.

The stack backend rejects every explicit legacy `-o/--output` value: `env`, `pretty`, `json`,
`toml`, `yaml`, `table`, and `csv`. `--output-format text`, `json`, or `stream-json` replace them.
`-o env` becomes `--env`.

`supabase stack list` reads the global managed-stack registry and reports each readable stack's
project, branch, runtime, and owner availability. Registry entries that cannot be read or decoded
are skipped with a warning on stderr identifying each stack; only a failure to read the stacks
directory itself fails discovery.
The text table shortens readable IDs for scanning; every `--stack` accepts that short ID, or any
unique prefix of at least 4 characters. Use `--output-format json` or `--output-format stream-json`
for the complete structured inventory with full IDs.

Listing is global and has no checkout filter. Owner availability is not service lifecycle or health;
use `supabase stack status` for live state. Registry directories without a state file are ignored
as remnants.

## Targeting a named stack from other commands

Every command that reaches the project's local stack accepts `--stack <name or id>` and acts on that
stack instead of the default one: the `db`, `migration`, `inspect` and `storage` commands, `gen
types`, `test db`, `seed buckets` and `functions serve`. Commands that never reach a stack, such as
`migration new` or `functions deploy`, reject the flag.

```sh
supabase start --stack feature-a
supabase migration up --stack feature-a
supabase db reset --stack 3f9a
```

`--stack` first matches a stack name under the current project root and branch, as `stack start`
does, then a full ID or a unique ID prefix of at least 4 hex characters from any checkout, so a name
always wins. Without the flag, `SUPABASE_STACK` selects the stack the same way, so one export per
worktree or shell covers every command, including `stack start`, `status`, `stop` and `destroy`.
Because an export outlives `cd`, `SUPABASE_STACK` as an ID only selects a stack of the current
project; pass `--stack <id>` to reach another checkout's stack. The flag overrides the variable.

A selected stack never falls back to the default stack. A value that matches no stack fails with an
error that names it and suggests the `supabase start` flag that creates a stack of that name, or
`supabase stack list` when the value looks like an ID. A command that needs the database of a
stopped stack fails the same way; `db start` starts it instead, and so does `db schema declarative`
when it generates or exports the schema. Among these commands, only `db start` creates a named stack
that does not exist yet.

The flag selects a local stack, so combining it with `--remote` (or its deprecated aliases) is an
error, and so is passing it while the legacy backend is selected; the variable is ignored there.
Migration files and configuration always come from the current project directory. To run several
stacks of one project at once, leave their ports out of the project config: a port set there is
claimed by every stack of the project.

## Selecting the top-level commands

The top-level `supabase start`, `supabase stop`, and `supabase status` commands use the legacy
backend by default. To route them to the corresponding `supabase stack` commands (`status` wraps `stack status`), set
`experimental.stack.enabled` to `true` in `supabase/config.jsonc`:

```jsonc
{
  "experimental": {
    "stack": { "enabled": true },
  },
}
```

In a project that uses `supabase/config.toml`, set `enabled = true` under `[experimental.stack]`
instead. The older forms, `SUPABASE_EXPERIMENTAL_STACK=1|0` and `stack = true` directly under
`[experimental]`, still work but are deprecated and print a warning on stderr. The new form wins
when both are set.

The selected backend determines accepted flags, help, and completion before the command is parsed.
Set the flag to `false`, or remove it, to restore the legacy top-level commands. The explicit
`supabase stack` namespace is available only when this flag is enabled. `supabase status` is routed
the same way as `supabase start` and `supabase stop`.

With the flag enabled, `supabase status` reports the linked project or branch, then runs
`supabase stack status`. Text output starts with the `Linked Project:` block (or `Not linked.`)
before the stack summary, and JSON or stream-JSON output adds a `linked_project` field, `null` when
the project is not linked, and the error output carries it too. The link block describes the
checkout (`--workdir`), not the stack `--stack` selects. `supabase status --env` prints exactly what `supabase stack status --env`
prints, with no link block. `supabase stack status` itself never reports the linked project.

Root help and root completion resolve the same feature flag from the environment or project
configuration. Help and completion for `start`, `status`, and `stop` resolve the same backend as the
command itself. If the project configuration cannot be read or parsed, or if `experimental.stack.enabled`
has an invalid value, routing falls back to the legacy backend and the stack namespace remains
unavailable. An invalid `SUPABASE_EXPERIMENTAL_STACK_ENABLED` value is still an error.

For temporary selection, set `SUPABASE_EXPERIMENTAL_STACK_ENABLED=1` to select the new backend or
`SUPABASE_EXPERIMENTAL_STACK_ENABLED=0` to select the legacy backend. This environment variable takes
precedence over `experimental.stack.enabled`; an unset or empty value falls back to the file setting.
Non-boolean values are rejected, including by `supabase link`, `supabase unlink` and `supabase
projects delete`, which read or write the project link. The override is applied before reading the
project configuration.

`supabase services` follows the same backend selection. In stack mode it lists image versions and
canonical `ghcr.io/supabase/cli/...` names, including Mailpit. The versions come from
`supabase/supabase.lock` when the project has a fresh one, else from the installed CLI's artifact
catalog. PostgreSQL uses the selected major version (15 or 17), or the catalog's OrioleDB build when
`db.orioledb_version` is set; invalid configuration, an unsupported PostgreSQL major, an OrioleDB
version the catalog does not pin, or a stale or unreadable lock warns with the cause and uses
catalog defaults. This inventory describes the lock or catalog, not running containers, downloaded
images, or service health. The Docker and native stack runtimes use the same versions, though a
running stack launched by another CLI version or using mirrored images may differ. Legacy version
pins and slim-image overrides do not apply in stack mode. Linked versions remain best-effort;
a mismatch warning recommends `supabase link`, which updates services set to `linked` (the
default) in the lock, while services pinned in `[local.services]` keep their version.

`SUPABASE_EXPERIMENTAL_STACK_ENABLED=1 supabase init` writes `"enabled": true` under `experimental.stack` in the new
project config and omits the Docker-era default ports so the stack is not pinned to them.
Without the environment variable, `init` still writes the established template with those ports
and without the stack flag. Blank `supabase bootstrap` uses the same scaffold.

When the flag is on, local targets of the `db`, `migration`, `test db`, `gen types`, and
`inspect` families use the project stack and provision a throwaway shadow database owned by the
stack runtime. The shadow runs the project's resolved database version, the OrioleDB build when
`db.orioledb_version` is set, and its baseline cache is keyed by that version. Top-level
`supabase pull` uses the same stack shadow as `db pull`. Targets selected with `--remote` stay on the Management API for engine selection.
A `--remote=<url>` database URL that matches the project config's host and port is still rewritten like a published
stack target for dump's tool container. Compose names (`supabase_db_*`, `supabase_network_*`,
`db:5432`) are not used. The stack backend requires the in-process pg-delta engine;
`--use-migra`, `--use-pgadmin`, `--use-pg-schema`, and `db pull --diff-engine migra` are
rejected (`--use-migra=false` and `--use-pgadmin=false` keep pg-delta and are accepted). The flag also routes local `functions serve` through the stack; other `functions`
commands retain their existing behavior.

`functions serve` requires a running project stack. It attaches to the existing Functions member,
waking it when needed. If Functions was excluded, it creates a temporary standalone Functions
instance on the stack's API listener without changing the saved composition. Ctrl-C destroys that
temporary instance; an existing member remains available. On a running stack, any difference
between the configuration serve resolves (env files, per-function `.env`, `[functions.<name>]`
settings, `--env-file`, `--debug`, `--no-verify-jwt`) and the saved one restarts Functions for
the serving session, and the saved configuration is restored on exit. Edits made while serving
apply on the next `functions serve`, because the stack backend does not watch files. Ordinary code edits
are picked up by the next invocation without a runtime restart. Import-map and inspector flags
are currently unsupported on this backend. Normal exit owns cleanup; forcibly killing the CLI
cannot guarantee restoration or removal of its temporary instance. Concurrent override sessions
for the same Functions instance are unsupported. Cleanup waits for submitted lifecycle operations;
additional signals do not force it to abandon cleanup. Restoration restores configuration and keeps
the service running; it does not return it to a sleeping state.

Stack mode resolves the Functions env like legacy `start` and `functions serve`: the shared
`supabase/functions/.env` file overrides `[edge_runtime.secrets]`, and `functions serve` also
reads each enabled function's own `.env` on every invocation; `--env-file` replaces those files
for the session. Multiline values are supported. `start` applies changes to the shared file and
restores default JWT verification only when it creates or replans the stack; a `start` against a
running stack keeps the current Functions configuration. Reserved `SUPABASE_*`
values in these files are skipped with a warning because the runtime supplies them. With
`--output-format stream-json`, readiness emits a result containing the instance ID and URL,
followed by live log events.

`storage ls`/`cp`/`mv`/`rm` and `seed buckets` (including bucket seeding inside `db reset`) also consult `experimental.stack.enabled`, with the same `SUPABASE_EXPERIMENTAL_STACK_ENABLED`
env-precedence rule as `start`/`stop`/`status`. See
[Storage and bucket seeding](#storage-and-bucket-seeding) below. Explicit `--remote`
targeting for these commands is unaffected by the flag either way.

`db start` brings up a postgres-only project stack on first create. An existing stack resumes its
primary database without changing other services (webhooks setup only, creating a missing
`supabase_functions` schema; no second overlay or migrate-and-seed).
`supabase start` while that postgres-only stack is running stops it and starts the full
configured stack, keeping data. `--from-backup` is not supported on the stack path.
A local `db reset` and declarative resets rebuild the existing database while retaining stack
identity, ports, and composition.

A local `gen types` and `inspect db …` resolve the project stack through the same
local database target as `db dump`. They do not start a stack.

On the stack backend, a local `db dump`, `migration squash`, and a local `test db` run
catalog tools attached to their owning stack. Tools use runtime-facing database addresses;
`test db` preserves the user, password, and database selected by the CLI resolver.

External `--remote` tools use CLI-owned adapters without creating a stack.
Supported native platforms run the bundled executable with `artifact/bin` on PATH. Other
platforms use a one-shot container from the catalog Postgres image. Neither path falls back to
host-installed PostgreSQL tools. Missing tools fail closed; container execution requires Docker.

A local `db lint` talks to the running stack over SQL. Catalog Postgres includes
`plpgsql_check`, so native and container stacks can `CREATE EXTENSION` inside the
lint transaction (always rolled back). It does not launch a client binary.

## Reading stack logs

`supabase logs` reads retained stdout/stderr from composition members and `gateway`
request lines from the shared API port. Interactive terminals open a browser; press `L`
to load more records. Pipes and machine output perform one finite read and exit.

Select a stack with `--stack <name or id>`. Repeat `--service <kind>` to select
services, use `--service postgres` for the database, or `--resource <instance-id>`
for one instance. `--service gateway` reads only request lines. Reads work while
the stack is stopped and never start an owner or service.

`--limit N` (default 100, maximum 1000) selects the initial newest lines. `--since`
accepts a duration (`10m`, `1h30m`), an ISO-8601 time, or `start` for each service's
latest launch. The default is the last hour. The requested lower bound stays fixed
when you load newer logs, and the header shows the captured end of each successful
load. Failed loads preserve the displayed rows and window.

Use `--output-format json` for an array of retained records, or `stream-json` for
`log-entry` and `log-marker` events. Each event's `data` preserves the retained
record, including instance IDs, launch IDs, and positions. Missing stacks and
unmatched services fail with status 1. Browser interruption exits 130.

The deprecated `supabase stack logs` keeps its existing `--tail` and `--follow`
behavior until removal in v4.

### Legacy stack logs

`supabase stack logs` prints the retained stdout/stderr of composition members, plus
the `gateway` request lines of the shared API port, and exits; `-f/--follow` then
streams new lines until interrupted. Select a stack with `--stack <name or id>`; the
repeatable `--service <kind-or-instance-id>` can include standalone services too, and
`--service gateway` reads only the request lines. History is read from the persisted
log files, so it works while the stack is stopped; `--follow` requires a running owner
and fails before printing anything without one. Neither mode starts an owner or
service, and Ctrl-C leaves services running.

`--tail N` (default 200) keeps the newest lines across the selected services and
`--since` takes a duration (`10m`, `1h30m`), an ISO-8601 time, or `start` for each
service's latest launch. Text uses `<service> | <HH:MM:SS.mmm> <line>` with aligned
labels, shows launches and lost output as dim separators, strips terminal control
sequences, and notes on stderr when the tail hides older lines. For automation use
`--output-format stream-json`: each `log-entry` contains `timestamp`, `service`,
`instance_id`, `stream`, `line`, and `source` (`history` or `live`), and markers are
`log-marker` events with `kind` and, for lost output, `count`. `--output-format json`
prints the history as one array and does not accept `--follow`. Missing stacks,
unmatched services, and `--follow` without an owner fail with status 1; interruption
exits 130.

The command emits a deprecation warning on stderr and remains available until v4.
Stream JSON also includes a `data` object containing the original retained record.

## Data and configuration

The backends own separate state and databases. Enabling the flag does not import, copy, seed from,
or reuse the legacy database, and does not stop a running legacy stack. Normal project migrations
and seed configuration are separate from importing legacy database data.

The flag is local CLI configuration in `supabase/config.jsonc`, `supabase/config.json` or `supabase/config.toml` and is
excluded from hosted project configuration. Routing applies the CLI's working-directory rules,
including `--workdir` and `SUPABASE_WORKDIR`, and prefers JSON when both files exist.

Stack mode rejects a `db.major_version` other than 15 or 17, a non-empty `experimental.s3_*` value
while `db.orioledb_version` is set, an `edge_runtime.deno_version` other than 2 while Edge Runtime
is enabled, and `analytics.backend = "bigquery"` or a non-empty `analytics.gcp_*` value while
Analytics is enabled. The error names the setting.

`[api.tls]` serves the API port over HTTPS, with plain HTTP only from loopback. The certificate must
have an IP subject alternative name for `127.0.0.1` (for example `mkcert localhost 127.0.0.1`;
bucket seeding and stack `storage` commands then also need
`NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"`), and
containers must reach the host from loopback: on macOS, Docker Desktop, colima and Podman machine
do; on Linux, rootful Docker, rootful Podman and rootless Podman on pasta don't, so a start that
serves the API over TLS fails there with `api.tls: unsupported networking`.

Stack mode keeps its state under `SUPABASE_HOME` and never reads or writes `supabase/.temp`: Storage
uploads live in `stacks/<stack-id>/uploads`, command scratch output (pgdelta debug bundles, Functions
bundling) in `tmp`, the release-check cache in `cli-latest`, and service versions come from
`supabase/supabase.lock`. See [Supabase home](supabase-home.md).

pg-meta, Storage and Studio run with the Node old-space limit their artifact sets: 96, 128 and
192 MiB. Override it with `heap_mb` (MiB, 64 to 65536) under `[experimental.stack.pgmeta]`,
`[experimental.stack.storage]` or `[experimental.stack.studio]`, or with
`SUPABASE_EXPERIMENTAL_STACK_PGMETA_HEAP_MB`, `SUPABASE_EXPERIMENTAL_STACK_STORAGE_HEAP_MB` or
`SUPABASE_EXPERIMENTAL_STACK_STUDIO_HEAP_MB`; a value below the default can make the service run out
of memory. Run `supabase stack stop` and then `supabase stack start` to apply a change. These tables
do not turn the stack on: in a config file, set `enabled = true` in their parent
`[experimental.stack]` table, since the boolean `experimental.stack = true` cannot hold them.

## Service versions

A stack runs the service versions pinned in `supabase/supabase.lock`, which `supabase start` writes
and the project commits so a team and CI run the same builds. Request versions under
`[local.services]`, per service or for all of them with `default`:

```toml
[local.services]
default = { version = "bundled" } # `linked` (the default) or `bundled`

[local.services.auth]
version = "v2.197.0" # an upstream version: the highest published revision
[local.services.realtime]
version = "v1.30.2-r1" # exactly revision 1 of that upstream version
```

`linked` follows the hosted project: `supabase link` (in stack mode) probes the linked project or
branch and records the version each service runs in the lock, then resolves `linked` entries to
those releases. A project that was never linked pins the bundled version and records it as
`unlinked`; a service the platform does not report, or a version slim-services does not publish,
pins the bundled version as `unobserved` or `unpublished`. `supabase link --frozen`, or `link` under
`CI` with an existing lock, records the link without changing the lock and warns when the hosted
versions differ. `bundled` pins the bundled version explicitly. An upstream version, optionally
with a `-r<N>` revision suffix, is resolved against the published slim-services releases and pinned
by content. `[db] orioledb_version` is shorthand for
the `database` specifier of that OrioleDB build, and a database version must match
`db.major_version`.

`supabase start` resolves only the services whose specifier changed, under a project lease that
serializes concurrent starts (a start waits up to 60 seconds for the lease, then fails), and leaves
the other pins where they are. Resolving a release specifier needs the network, so a first start
with an explicit service version or `[db] orioledb_version` cannot run offline, even when the CLI
bundles that version; a first start that keeps `linked` or `bundled` does not need it. `supabase
start --frozen` fails instead of resolving when the lock is missing or stale; it is implied when
`CI` is set and a lock exists. A start never calls the Management API and needs no login: it warns when `supabase/.link.json`
targets another project or branch than the lock observed (run `supabase stack update`), and when
this CLI bundles a newer revision of a locked version. A lock that is malformed, does not match the
format, or comes from a newer CLI always fails the start. The lock's JSON Schema is published at
`https://supabase.com/schemas/supabase-lock/v1.json`, and every write sets `$schema` to that URL. A
lock whose `$schema` is any other string, or absent, still reads, and takes the URL on its next
write. CLI v2.122.x rejects a lock with that URL, so upgrade every CLI that reads the lock, CI
included, to v3.0.0 or later before committing a rewritten one. A database with initialized data keeps
its build: any change other than a new `-rN` revision of the same build (a different upstream build,
release line or major) is refused. The refusal offers to keep the data by pinning the recorded build with
`local.services.database.version` in your config file, setting `db.major_version` back when the major differs and removing any
`db.orioledb_version` when an OrioleDB build is requested, or to run `supabase stack destroy` and recreate it. `supabase link`
and `supabase stack update` warn when the versions they lock would be refused by an existing stack's
data. A database that never initialized adopts the change.

The project lease is `supabase/.supabase.lock.lease`. Before taking it, the CLI adds it and the
lock's staged writes (`.supabase.lock.*.tmp`) to `supabase/.gitignore` when they are missing. A
frozen start reads the lock without the lease and leaves `supabase/.gitignore` untouched; lock
writes are atomic renames, so it never sees a partial file.
When a `linked` service's observed release cannot be fetched because the release host is
unreachable, the start keeps going with the bundled version, recorded as `unobserved`, and warns;
any other failed resolution fails the start without writing the lock.

`supabase db reset`, the shadow database of `supabase db diff`, and the temporary Functions instance
of `supabase functions serve` read the lock without the lease and never resolve. Without a lock
they use the versions this CLI bundles, and an explicit service version it does not bundle fails
with `supabase/supabase.lock not found; run supabase start to create it`. A stale lock fails with
`is stale for: <service> (<reason>)`, except for a shadow database of a remote with a
`[remotes.<ref>]` block, which takes the bundled version of each stale service and fails only when
one of them has none.

## Port intents

Host listener assignment for `supabase stack` is documented in [Port intents](./supabase-home.md#port-intents).

## Host firewall

With rootful Docker Engine on Linux, service containers reach the stack's host listeners through
the bridge gateway (`host.supabase.internal`, `172.17.0.1` on the default `docker0` bridge). A
host firewall that drops incoming traffic, such as ufw's default `deny (incoming)`, makes service
setup fail (realtime logs `tcp connect (host.supabase.internal:<port>): timeout`). Allow the
bridge to reach the automatic port range and the ports a plain `supabase init` writes:

```sh
sudo ufw allow in on docker0 from 172.17.0.0/16 to 172.17.0.1 port 20000:32767 proto tcp
sudo ufw allow in on docker0 from 172.17.0.0/16 to 172.17.0.1 port 54320:54329 proto tcp
```

Containers connect to the database, API and other service ports, not only the port in the error,
so allow any other port your project config sets the same way. The destination is the address
`host.supabase.internal` resolves to. For rootful Podman (`podman0`) or a custom bridge, use its
interface and subnet. These rules let any container on the bridge reach any host service on those
ports; if you run untrusted containers there, allow only the ports your stack uses, which can
change after `supabase stack destroy`. A stack on the native runtime (`--runtime native`) does not
use the bridge.

## Service selection and shutdown

With the current defaults, enabled non-database services with endpoints are lazy and stop after
60 seconds without traffic, Studio after 5 minutes; Functions has no automatic idle stop. A service
that a running service depends on stays up until that dependent stops. An active HTTP request keeps a
capability running; an idle HTTP keep-alive socket does not. Open WebSocket or TCP connections
keep a capability running during idle periods. Use `supabase stack start --eager` to activate all
enabled capabilities and disable automatic idle stops. A request arriving while a capability is
stopping waits for cleanup and then wakes it when the stack still permits activation. Manual
`supabase stack stop` prevents wake up until the stack is started again. A cleanup failure can
block new connections until `stop` and `start` complete recovery; a destroy failure can be retried
with `destroy`.

`supabase stack restart` reuses an existing stack's saved effective configuration. It stops and
starts the same stack identity, preserving its data. Normal startup may still download missing
artifacts using its current preparation policy. Select a stack with `--stack <name or id>`. The
restart handler does not reload project configuration. Set `SUPABASE_EXPERIMENTAL_STACK_ENABLED=1` when
restarting by ID outside the project or with invalid project configuration, so feature routing does
not depend on that configuration. Start selection and activation flags such as `--exclude` and
`--eager` remain in the saved stack configuration; `--preparation` applies only to that invocation.
A later normal `start` reloads the project configuration and current flags. An unconfigured stack
must be initialized with `supabase stack start` before it can be restarted.

`supabase stack start --exclude studio,analytics -x mail` disables those services in the effective
start configuration without changing the project file. Valid names are `rest`, `auth`, `realtime`,
`storage`, `functions`, `studio`, `mail`, `analytics`, and `pooler`; the database is required.
Excluding `rest` while Studio remains selected is rejected; excluding `analytics` does not affect
Studio. The effective configuration is
retained in stack state, so starting without `--exclude` restores the project's configured services.

`supabase stack stop --all` stops every managed stack while preserving data. Registry entries that
cannot be read or decoded are skipped with a warning on stderr; only a failure to read the stacks
directory itself fails discovery, before any stop is attempted. Individual stop
failures make the command fail and identify the affected stack IDs with their error details; no
success or not-running summary is emitted when a stop fails.

`supabase stack destroy --stack feature-a` permanently removes exactly that stack, its data and its Storage
uploads (`stacks/<stack-id>/uploads`) after confirmation. Use `--yes` for unattended execution. Repeat `--stack` to destroy several stacks
after one confirmation; every value must resolve before anything is destroyed, and a stack that fails
to be destroyed does not stop the rest, though the command still fails.

`supabase stack prune` destroys, after one confirmation, the stacks whose project directory no
longer exists, such as those of deleted worktrees or moved directories; `--dry-run` only lists
them. A directory on an unmounted drive counts as missing, so check with `--dry-run` first.

## Storage and bucket seeding

The `experimental.stack.enabled` flag (with the usual `SUPABASE_EXPERIMENTAL_STACK_ENABLED=1|0` env
precedence) routes several command families at once: the top-level `start`/`stop`/`status`
commands, the `stack` namespace itself, `db`/`migration`/`test`'s local targets (above), and
now `storage ls`/`cp`/`mv`/`rm` and `seed buckets` (including the bucket seeding step inside `db
reset`). An explicit `--remote` target for `storage`/`seed` is
unaffected by the flag either way.

Under the stack backend, local Storage operations resolve their endpoint and credential from
the selected composition rather than `[api]`/`[api.tls]`: the endpoint is the Storage member's
observed HTTP binding plus `/storage/v1/...`, and the service-role JWT is the one the stack saved
with its credentials. The stack is located by the project root (workdir realpath) through the
`@supabase/stack` API, which reads stack state under `SUPABASE_HOME`. A stack started with
`[api.tls]` serves that endpoint over HTTPS, and Storage uses the certificate saved at start,
not the project config: a saved certificate with a self-signed root is the only trusted CA; a CA-issued
one is verified against Bun's default trust store and `NODE_EXTRA_CA_CERTS`.
Neither `storage` nor `seed buckets` ever creates a stack; the legacy `[api]`
port/external-URL/TLS fields, their `SUPABASE_API_*` overrides, `SUPABASE_AUTH_JWT_SECRET`/
`SUPABASE_AUTH_SERVICE_ROLE_KEY`, `SUPABASE_SERVICES_HOSTNAME` and the Docker daemon hostname are
legacy-backend only and are not consulted on this path. The service-role JWT is never printed or
logged.

Storage's capability state gates these operations:

| Storage capability state                   | Effect                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled` (e.g. `stack start -x storage`) | Fails with `StackStorageCapabilityError` ("Storage is disabled for this stack."), guiding the user to enable Storage and run `supabase stack start` without `-x storage`.       |
| `failed` / `stopped`                       | Fails with the same `StackStorageCapabilityError` ("Storage failed to start for this stack"/"Storage is stopped for this stack"), guiding the user to `supabase stack restart`. |
| `dormant` / `starting` / `ready`           | Proceeds immediately; the gateway handles lazy activation without client-side waiting.                                                                                          |
| `stopping` with wake retained (idle stop)  | Proceeds immediately; the gateway waits for cleanup and wakes Storage.                                                                                                          |
| `stopping` after manual `stack stop`       | Fails like `stopped` because manual stop disables wake-up until the stack starts again.                                                                                         |

A stack that is not registered, not running, has no primary database, or whose stack API is
unavailable fails with `StackStorageUnavailableError`, guiding the user to run `supabase stack
status`/`supabase stack restart`, or `supabase start` when the stack has never been configured.
Missing Storage HTTP endpoints fail with `StackStorageCapabilityError`, as do other Storage
capability failures. A stack-gateway 502/503 encountered while Storage activates is reported as
`StackStorageCapabilityError` guiding the user to `supabase logs --service storage` then `supabase stack
restart`, not as a raw status body — but only for a local target; a `--remote` failure passes
through unchanged. All of these failures exit `1` for
`storage`/`seed buckets`, and no HTTP
request is sent when Storage is disabled or the stack is not running.

**Lazy activation.** A `dormant` or `starting` Storage capability is not yet listening; the stack
gateway activates a lazily-configured Storage on the first request that reaches it and holds that
request until it is ready, rather than the CLI polling capability state itself. A request that
arrives while Storage is `stopping` after an idle stop waits for cleanup and then wakes it the same
way. A manually stopped capability keeps wake-up disabled until the stack starts again. These
states are observed directly by Storage operations, including `stack start`.

**`stack start` seeds on first configured start.** When a `stack start` (or the top-level `start`
under the flag) invocation runs the stack's first configured start (never when it resumes an existing one) and
Storage is not `disabled`, it seeds `[storage.buckets]` and, while `storage.vector.enabled`,
`[storage.vector.buckets]` against the stack before printing status, reusing the `seed buckets`
core. A project with no `[storage.buckets]` or
`[storage.vector.buckets]` configured resolves no credentials and prints nothing. Auto-confirm is
safe here since a first-start stack has no pre-existing buckets. Any other unusable Storage state,
a missing capability/endpoint, a gateway activation failure, or an invalid bucket entry fails the
`start` command; startup does not silently skip the configured seed.

**A local `db reset` and declarative reset** reapply the catalog, migrations, and seeds before
resuming the saved composition. Bucket-seeding failures warn after the database reset succeeds.
When the catalog, migration, or seed step fails or is interrupted while the database is running, the
reset resumes the saved composition and still fails with the original error. When the services
cannot be resumed, or wiping and restarting the database fails or is interrupted, it warns to run
`supabase stack restart` and then `supabase db reset` again. If the stack was stopped from another
terminal meanwhile, the reset does not warn.
