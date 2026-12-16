# CLI contracts

Rules for changes that are rare but costly to get wrong. No check enforces them, so read this
before you remove a command or flag, touch telemetry, edit a reference overlay, load config, or
add I/O.

## Removing a command or flag

Removal is breaking. First ship a stable deprecation warning on stderr that names the replacement
and the major version that removes it. Then remove it on `next`, replacing the command with a
tombstone instead of deleting it. `db remote commit` is the reference.

- Fail with `removedCommand(suggestion)` (or `removedFlag` for a flag) from
  `src/command-internal/removed-command.ts`, wrapped in `withCommandTelemetry()` and
  `withJsonErrorHandling`. Provide only `commandRuntimeLayer` and `telemetryStateLayer`.
- Keep the old flags and arguments so existing invocations reach the removal error, not a parse
  error. Register the command with `Command.unlisted`.
- Delete the handler, its tests, and its docs pages, and remove its `withDeprecated` annotation.
- Test every tombstone through the real parser, with and without its old flags, and assert the
  `RemovedSurfaceError` message and suggestion.

The rest of the established surface is a contract too: command paths, flags, output text and
streams, exit codes, API request shapes, and state locations (`~/.supabase/…`,
`<workdir>/supabase/.temp/…`, keyring entries). Change them only on purpose, and update the
tests and docs that the change affects.

## Telemetry

- Do not remove, rename, or reshape custom events. Keep their names, payloads, and timing, such
  as login aliasing after the token is saved and stack-started after health succeeds.
  [`analytics.md`](analytics.md) and `src/shared/telemetry/event-catalog.ts` list the current
  events.
- Keep error tags stable: a tag is the error's identity in analytics.
  `src/shared/telemetry/error-tag-stability.unit.test.ts` checks them against a snapshot.
- Put a flag in `safeFlags` only when its value can never carry user data. Keep free-form user
  input redacted. The target flags (`--linked`, `--project-ref`, `--db-url` and the like) are
  handled by `withCommandTelemetry` and need no entry.

## Reference overlays

Overlays under [`supabase/`](supabase/) are written by people, or edited only when a person asks
for it. Do not add, rewrite, or remove an overlay without explicit permission to edit that
overlay. A request to implement a command, or a general instruction to update docs, is not that
permission. This applies when resolving merge conflicts too.

When command behavior changes, check the affected overlays against the implementation. Report any
claim that no longer holds, with its location and the evidence, and wait for permission before
editing it.

## Loading config

Load the resolved config once per command and pass it down: `CliConfigValues.load` (or
`loadResolvedConfigContext`) at the top, then hand the result to helpers. Do not reload a config
a caller already holds. `tools/repo-policy.ts` only catches a second `loadResolvedConfigContext`
call in the same file, so a reload in a helper in another file passes the check.
[`packages/config/docs/cli-config-loading.md`](../../../packages/config/docs/cli-config-loading.md)
covers the resolution order and the API.

## Instrumenting I/O

Give new I/O (HTTP, SQL, filesystem beyond a small read, child processes, containers, waits) and
millisecond-scale work a named span: `Effect.fn("Area.operation")`, or
`Effect.withSpan("<command>.<phase>")` for handler phases. Annotate outcomes that help debugging,
such as counts, cache hits, attempts, and exit codes. Use `Effect.fnUntraced` for pure helpers and
per-item loop bodies. [ADR 0027](../../../docs/adr/0027-cli-tracing-conventions.md) and
[`tracing-monitoring.md`](tracing-monitoring.md) cover naming and what never to record.

## Terminal look

Text output on a terminal has two looks until v4: `current`, the default, and `next`, chosen with
`--ui`, `SUPABASE_UI` or `supabase ui next` (see `src/shared/output/look.ts`). Piped and machine
output are the same in both. Handlers never branch on the look: wording that differs lives in the
command's `.format.ts` as `byLook({ current, next })`, and shared output code decides the rest.
The current look must match the release byte for byte; check it with
`pnpm --filter @supabase/cli-e2e output:parity <release tag>` after a CLI build.
