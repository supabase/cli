# CLI migration compatibility

These tests verify current machine output against captures from a pre-migration CLI. The standard
CLI E2E project only reads baselines. Recording is a separate local command and refuses CI.
The recorder writes `*.baseline.json` files. The formatter skips them to preserve the recorded bytes.

Database-backed migration-history cases are skipped on Windows. On Unix they require `pg_config` on `PATH`, and
`initdb`, `pg_isready`, `postgres`, and `psql` in its reported `--bindir`. Run as a non-root user.
The fixture starts a temporary server on its own Unix socket and does not use an installed cluster.
The two-migration squash case also needs Docker and an available shadow database port (`57439`).
Only this case exposes the Docker CLI to the test process. Its baseline excludes Docker image pull progress.

## Add a command

1. Add `<command>.scenario.ts` and register it in `scenarios.ts`. Define argv, synthetic loopback
   routes and cases there. Each case names its output format and expected exit code. Mark a route
   `required` when reaching it is part of the outcome. `<format>` in argv expands per case.
2. From the repository root, record against a trusted, locally available pre-migration commit:

   ```sh
   bun apps/cli/tests/migration-compat/record.ts <scenario> <git-revision>
   ```

   This builds a temporary Git archive using the revision's lockfile and captures actual stdout,
   stderr, exit code, and ordered requests (including retries) into `<scenario>.baseline.json`. Use `--output <new-file>` to review a
   candidate beside an existing capture. The recorder never replaces a file. Review the revision,
   argv and outputs before adding a new baseline; do not replace one just for timestamps.

3. Build and verify the current CLI:

   ```sh
   pnpm exec turbo run supabase#build
   pnpm --dir apps/cli test:e2e:run tests/migration-compat
   ```

The recorder needs a POSIX shell environment, Git, tar, Bun, Node, pnpm and the revision's
dependencies already populated in the default local pnpm store. It installs offline from the
trusted revision's frozen lockfile, without lifecycle scripts or online policy rechecks. It
supports revisions with this workspace's tracked build inputs and `apps/cli` binary build script,
not older repository layouts. The output's parent must exist and support hard links.

Subprocesses get a fresh home and working directory, fake credentials, disabled telemetry and
update checks, a loopback profile, and no ambient credentials or proxy settings. Fixtures must
stay local. This is not an OS sandbox for untrusted revisions or binaries.

## Approved login difference (CLI-3401)

The historical `login` capture stays unchanged. For `json-profile-write-failure` and
`stream-json-profile-write-failure`, the verifier asserts that only the premature success record
is removed. The exact `ProfileSaveError` record (with the same path and timestamp normalization),
empty stderr, request sequence, and exit code 1 still match the capture. The credential was saved
before profile persistence failed and is not rolled back. Every other login case compares
against its capture without this adjustment.

## Approved branch region difference

The Management API returns a required `region` on branches, which the historical captures predate.
For successful `branches-selector` and `branches-update-standalone` updates, `branch-provisioning`
creates and populated `hosted-inventory` branch lists, the verifier asserts that machine output
contains the field and matches the capture once it is removed.

## Approved inventory failure differences (CLI-3402)

The historical `hosted-inventory` and `inventory-variants` captures stay unchanged. Error output
is not a compatibility contract, so two failure paths differ on purpose:

- For `branches/env/*`, `functions/env/*`, `secrets/env/*`, and `branches/denied/yaml-stream-json`,
  the verifier asserts that the JSON
  error envelope gains only a leading `target` field. Exit code, stderr, request sequence, and the
  remaining envelope bytes still match the capture.
- For `logs/alias-before-legacy-output/*`, the verifier asserts empty stderr. The `-o` rejection
  now runs before the handler prints the `--stack-id` deprecation line. Stdout, request sequence,
  and exit code still match the capture.

Every other case in both scenarios compares against its capture without adjustment, except the
`inventory-variants` `projects/*` cases covered by the approved `projects list` difference below.

## Approved project API key failure differences (CLI-3403)

For `projects-api-keys`, the `json/denied` and `stream-json/denied` cases use `-o yaml`.
Their 403 errors gain only the leading `target` field. The verifier checks that addition
against the original captures. The `json/denied-plain` and `stream-json/denied-plain` captures
omit `-o yaml` and already include `target`, so they need no adjustment.

For `json/unlinked` and `stream-json/unlinked`, the verifier expects the `suggestion` field
added to `ProjectRefNotLinkedError` in #8116. All other fields match the original captures.

## Approved Branch Selector Failure Difference (CLI-3409)

For `branches update`, `pause`, and `unpause`, a 403 with `--output-format json` or
`stream-json` and `-o json|yaml|toml|env` gains only a leading `target` field, as approved
[in the parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-72abec34).
Without `-o`, or with `-o pretty`, the historical error already includes `target`.
Both scenarios compare the remaining error bytes, stderr, exit status, and request order
against captures from the pre-migration revision.

## Approved Network Bans Failure Difference (CLI-3410)

When `-o` is combined with `--output-format json` or `--output-format stream-json`, an error
raised after project resolution may gain a leading `target` field. The verifier checks this
addition against the original captures for `network-bans-get` (`mixed-denied`, `raw-env`,
`env-denied`) and `network-bans-remove` (`mixed-denied`). The remaining stdout bytes, stderr,
exit status and ordered requests must match. No other case has an allowance in these scenarios.

## Approved Network Restrictions Differences (CLI-3411)

On `network-restrictions get` and `update`, an error after project resolution may gain a leading
`target` field when `-o` is combined with `--output-format json` or `--output-format stream-json`.
The `network-restrictions` scenario checks this in `{get,replace,append}/{json,stream-json}/mixed-denied`.
The remaining stdout bytes, stderr, exit status and ordered requests must match the historical
capture.

For empty-list PATCH success in JSON and stream-JSON, `status` may move ahead of `updated_at`,
`applied_at`, or both. The verifier accepts historical bytes or that move alone, preserving the
order of the timestamps. Legacy YAML still matches the historical bytes exactly. No other
case in this scenario has an allowance.

## Approved Config Failure Differences (CLI-3418)

The [parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-a713e707) covers five `config` cases with `-o yaml`:

- `stream-json/{diff,pull,push}-missing-token`: with `--agent=yes` and no token, the sign-up hint moves from a stdout log event to plain stderr. The error stays on stdout.
- `{json,stream-json}/push-mixed-denied`: after target resolution, the error gains only a leading `target` field.

The verifier checks the historical hint text, remaining error bytes, exit status and ordered requests.

## Approved Postgres configuration failure difference (CLI-3413)

For `postgres-config get`, `update`, and `delete`, the `mixed-denied` cases in `postgres-config`
(`-o yaml`) and `postgres-config-mixed-failures` (`-o json|toml|env`) keep their historical
captures. After project resolution, JSON and stream-JSON errors gain only the leading `target`
field. The verifier checks the remaining bytes, exit status, and request order against the captures.
See the [parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-a0718a6f).

`postgres-config-missing-token` covers failures before project resolution. With `--agent=yes`
and `-o yaml`, both JSON and stream-JSON keep the sign-up hint on stderr and only the error on stdout.

## Approved SSL enforcement failure difference (CLI-3412)

The four `ssl-enforcement` cases named `get|update/json|stream-json/mixed-denied` keep their historical captures. The verifier expects only a leading `target` field after project resolution, per the [parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-0dba8807). Other cases compare without this adjustment.

## Approved backup restore failure difference (CLI-3407)

For `backups-restore`, a resolved target appears in machine errors even when a legacy `-o` flag
selects text rendering locally. For `{json,stream-json}/denied/{json,yaml}`, the verifier expects
only the leading `target` field to be added to the historical error. Plain-text errors and errors
before target resolution remain unchanged.

## Approved SSO Failure Difference (CLI-3417)

The `sso` scenario covers all six commands. For JSON and stream-JSON, the five `mixed-denied`
cases and `show` with `-o env` gain only a leading `target` field after project resolution.
The [parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-4e4f143b)
requires the remaining bytes, stderr, exit status and ordered requests to match the original captures.

`sso-failures` checks text 403 responses and missing credentials for all five API-backed commands.
With `--agent=yes -o yaml --output-format stream-json`, the [approved exception](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-a3453129)
moves the sign-up hint from a stdout info event to stderr. The hint text, error event, exit code
and request sequence must match the captures. JSON and text compare without adjustment.

## Approved Snippets Failure Differences (CLI-3419)

The [parent decision](https://linear.app/supabase/issue/CLI-3183/parent-issue-compatible-command-migrations#comment-4a4ab99e)
allows two changes for `snippets list` and `snippets download`. Keep the original captures.

- After project resolution, JSON and stream-JSON errors gain only a leading `target` field in
  both commands' `mixed-denied` cases and in `list`'s `invalid` and `toml-error` cases.
- With `--agent=yes -o yaml --output-format stream-json` and no token, the sign-up hint moves
  from a stdout info event to plain stderr. The verifier checks the exact hint and error event.

Exit status and ordered requests must still match. No success cases change.

## Approved `projects list` difference (CLI-3555)

The historical captures stay unchanged. Listing projects does not need a linked project, so the CLI
no longer prints `Cannot find project ref. Have you run supabase link?`. For every `projects-list`
and `projects-list-raw` case and each `inventory-variants` `projects/*` case, the verifier removes
only that stderr line; stdout, exit code, and request sequence still match.

## Approved `migration new` difference (CLI-3118)

The historical `migration new` capture stays unchanged. For `json/invalid-name` and
`stream-json/invalid-name`, the verifier asserts that only the diagnostic text differs. The CLI now
rejects any name containing `/` or `\`, including names such as `foo/bar` that stay inside the
migrations directory, so the message changed from `must not escape the supabase/migrations
directory` to `must not contain "/" or "\"; migrations cannot be nested in subdirectories`. The
error code, empty stderr, empty request sequence, and exit code 1 still match the capture. Every
other `migration new` case compares against its capture without this adjustment.

## Approved `encryption get-root-key` difference (CLI-2991)

The historical `encryption` capture stays unchanged. The root key is now masked unless `--reveal`
is passed, so for `get-root-key/{json,stream-json,text}/ok` the verifier asserts that only the key
differs: `synthetic-fixture-key` is printed as `******`. Exit codes, stderr and request sequences
still match the capture. Every other `encryption` case compares against its capture without this
adjustment.
