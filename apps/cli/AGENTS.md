# CLI Agent Guide

Contracts specific to `apps/cli`. The root [`AGENTS.md`](../../AGENTS.md) owns the common rules.
The guard tests (`code-structure`, `cli-config-contract`, `cli-config-flag-ownership`,
`target-policy`, `error-actionability-coverage`, `error-tag-stability`), `tsc`, and `oxlint`
enforce the structural rules; read a failing guard's message before changing the guard.

## Ownership

Top-level commands live in `src/commands/`, family helpers in the family directory, cross-family
helpers in `src/command-internal/`, and universal infrastructure in `src/shared/`. Copy the file
shape of a neighbouring command. Read `src/shared/`, `src/config/`, `src/auth/`,
`src/telemetry/`, `src/output/`, and `src/command-internal/` before adding an equivalent helper.

Share a responsibility at the narrowest common owner, and hoist only when a second concrete
consumer exists. Config validation has one home, the check units under
`src/command-internal/config-check-*`; extend the parity test when shared validation changes.

## CLI compatibility

The established CLI surface is a contract: command paths, flags, output text and streams,
filesystem and keyring state locations, API routes and request shapes, exit codes, and telemetry
event names, timing, and payloads. Current tests, the error-tag fixture, the telemetry event
catalog, and shipped behavior are the source of truth. Update the tests, fixture, catalog entries,
and user docs that an intentional behavior change affects.

- `linkedProjectCache.cache(ref)` and `telemetryState.flush` run through `Effect.ensuring`; follow
  `commands/backups/list/list.handler.ts`.
- Text-mode errors use `Output.fail` on stderr and keep the suggestion.
- Honor both output flags: `-o`/`--output` takes precedence over `--output-format`, and stdout is
  payload-only for either machine flag. Wrap asynchronous API work in `output.task`.
- Never widen `AllowedRunCliServices` to silence a `tsc` error; provide the layer in the command.
  A production layer change, or a path that can reach `promptYesNo`'s non-TTY branch, needs a CLI
  build (`pnpm exec turbo run supabase#build` from the root) and a targeted binary smoke test of
  `apps/cli/dist/supabase`; handler tests do not prove layer wiring.
- A handler that rebuilds a mapped status error forwards its `entitlement`.

### Removing a command or flag

Removal is breaking. First ship a stable deprecation warning on stderr that names the replacement
and the major that removes it, then remove on `next`, leaving a tombstone; `db remote commit` is
the reference. Keep the old flag and argument config so existing invocations reach the removal
error instead of a parse error, and test the tombstone through the real parser.

## Reference overlays

`apps/cli/docs/supabase/` overlays are human-authored. Do not add, rewrite, or remove one without
explicit authorization; a command implementation request does not grant it. When command behavior
changes, check the affected overlays against the implementation and report contradictions with
the claim, its location, and the evidence, then wait.

## Config values

Every config value resolves in one order for every command: flag > shell env > project `.env*` >
`config.toml` > default. Read values through `CliConfigValues` (`load` once per command, then
`get(CliConfigKeys.<path>)`), declare config-backed flags with `CliConfigKeys.<path>.flag`, and add
a key by adding the field to `CliConfigSchema`. Exceptions live in
[ADR 0032](../../docs/adr/0032-config-value-precedence.md) and nowhere else.

## Experimental features

Experimental paths may change outside the stable compatibility promise, but before renaming a
family identify published config, disk, server, and telemetry boundaries and record the approved
compatibility decision in the PR.

## Telemetry and errors

An error's tag is its PostHog fingerprint identity; preserve it when renaming classes. Do not
remove, rename, or reshape custom events. `safeFlags` may include only values that carry no user
data; keep free-form user content redacted.

Give every new error class an `[ErrorActionabilityId]` getter from an existing preset. Branch only
on fields the error carries, never on parsed messages, and keep user-controlled paths, SQL, refs,
hosts, URLs, tokens, and response bodies out of declarations.

## Targets and hosted consent

Declare a leaf's target group with `withTargetPolicy` and its target flags only through
`targetFlags`. Hosted writes call `requireHostedMutationConsent` after the plan and before the
first persistent effect. Never read stdin for consent or pass a default target. See
[ADR 0033](../../docs/adr/0033-target-selection-and-hosted-mutation-consent.md).

## Tests

Keep CLI tests hermetic: pin per-test temp paths with `useTempWorkdir`, and add
`isolatedHomeLayer` for real settings or credentials layers. Keep help-text coverage in
integration tests through the flag parser. Cross-backend consumer behavior lives in
`tests/contract/`; a parity fix adds the case it makes pass there.

Live tests (`*.live.test.ts`) run only when the command must reach the real platform. They use
the `tests/helpers/live.ts` fixture, keep one golden path per command, run serially, and clean up
only what the suite owns.

From `apps/cli`, `pnpm dev <args>` runs `src/main.ts`. Do not run the full E2E suite
automatically.
