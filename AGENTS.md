# Supabase

Bun monorepo with workspaces under `apps/` and `packages/`. `pnpm` is the package manager; use
`pnpm <script>`, never `bun run` or `npm run`.

## Workspaces and naming

- `apps/cli` — published `supabase` CLI
- `packages/api` — typed Management API client
- `packages/config` — published config schema and generated types
- `packages/stack` — local Supabase stack runtime
- `packages/cli-*` — published platform binary wrappers

Use an existing TypeScript/Bun workspace, especially `packages/api`, as the package-structure
reference. Published `apps/cli` and `packages/config` are not private;
`packages/cli-*` has its own shape. Lint, format, and unused-code tooling is
root-owned.

### Config Naming Vocabulary

The config vocabulary is settled: `CliConfig` is the local config document, `ProjectConfig` is
the hosted-project subset, and `CliSettings` is CLI runtime settings. Use `Cli*` for local
checkout concepts and bare `Project*` for hosted concepts; helpers follow the family they serve.
Use a family-neutral name when a symbol deliberately spans both families. See the
[naming ADR](docs/adr/0020-config-naming-vocabulary.md) and
[config loading guide](packages/config/docs/cli-config-loading.md) for details, and
[config instructions](packages/config/AGENTS.md) for its separate release train.

## Effect

Always use the [Effect skill](.agents/skills/effect/SKILL.md) when writing or changing code. Read
the references relevant to the task before editing. Write
all TypeScript runtime code in Effect. Promise-returning APIs are allowed only as package exports
for consumers that do not use Effect.
The skill is authoritative for Effect coding practices when repository instructions conflict.

`vendor/effect/` is the Effect source at the version the `pnpm-workspace.yaml` catalog pins. Read
it, starting with `vendor/effect/LLMS.md`, for APIs and idioms instead of guessing or searching the
web. Never edit or import from it; after changing the catalog's `effect` version, run
`pnpm vendor:effect` and commit the result.

Effect linting is part of the repo lint (`.oxlintrc.json` extends the Effect oxlint preset); run
`pnpm lint:check` or `pnpm lint:fix` from the repository root; `lint:fix` also applies suggestion
fixes, so review its diff. `ignorePatterns` keeps `.github/scripts`, the npm launcher shim, compute
stack templates and the generated API contracts and feedback types out of the lint.

Instrument by default: when you add or change code that does I/O (HTTP, SQL, filesystem beyond a
small read, child processes, containers, waits) or millisecond-scale work, give it a named span
(`Effect.fn("Area.operation")`, or `Effect.withSpan("<command>.<phase>")` for handler phases) and
annotate outcomes that help debugging, such as counts, cache hits, attempts, and exit codes. Keep
`Effect.fnUntraced` for pure helpers and per-item loop bodies. Follow the
[tracing conventions ADR](docs/adr/0027-cli-tracing-conventions.md) for naming, attribute rules,
and what never to record.

## Commands, validation, and workflows

Package scripts are the source of truth for leaf workspaces; root-owned Turbo coordinates build,
generation, quality, live, and auxiliary workflows. Inspect dependencies with
`pnpm exec turbo run <task> --dry=json`.

Keep the local feedback loop fast; full CI runs for ready PRs targeting `develop`.

- Documentation-only edits need formatting and reference checks. Code changes need relevant
  type/lint checks and affected unit/integration tests, using package scripts and root-owned tools.
- Before pushing, run formatting and applicable lint checks on all changed files and fix any
  findings in those files.
- Broaden checks when shared behavior or runtime wiring changes warrant it, or when requested.
  Run targeted E2E when the subprocess boundary matters; run full E2E only on explicit request.
- Repeat checks only after changes or failures that could affect their result.
- Fix failures caused by the change and report any unresolved validation blockers. Investigate
  unexpected failures without automatically expanding the task into unrelated repairs.

Use `pnpm test` only when its scope fits the change; the CLI's aggregate script includes full E2E,
so use `pnpm run test:unit` and `pnpm run test:integration` with affected test files locally.
When repo-wide validation is warranted, use root `pnpm check:all` or `pnpm fix:all`. These are the
repo-wide quality entrypoints: `check:all` runs lint, format, knip, type, and
GitHub Actions workflow checks (jactionlint and shellcheck, installed by mise); `fix:all` applies
lint, format, and knip fixes. Do not use production `as` casts to silence type
errors.

Use root Turbo entrypoints for live and auxiliary workflows:

```sh
pnpm run build
pnpm run generate
pnpm exec turbo run supabase#build
pnpm run test:live
```

## Independent review

For substantial redesigns, use an available independent reviewer at the design stage, after a
meaningful implementation boundary, and for the final code and tests. Usually run two or three
focused rounds per checkpoint and stop at consensus. The reviewer should assess how findings were
fixed and verified, refuted with evidence, or accepted within the authorized tradeoff, with no
material objections remaining; do not force agreement. Report unresolved decisions and continue
only work that does not depend on them. A user-requested further round takes precedence;
an authorized workflow needs no repeated permission, and review never replaces execution evidence.

## Comments

Comments exist for the next reader, not as the author's audit trail. Code states what happens; a
comment states only the why that the code cannot carry. Most code needs no comment at all.

### When to comment

Write a comment only for an invariant or constraint the types cannot express, an external quirk,
a decision that would otherwise read as a bug, or a pointer to an ADR, docs page, or upstream
issue. If the rationale needs more than three lines, move it to documentation.

### How to comment

- Prefer one sentence of JSDoc on exported symbols; use tags such as `@deprecated` and `@see` when they carry useful meaning.
- Skip JSDoc on self-explanatory internal helpers and keep inline comments to one or two lines.
- Describe behavior in its own terms and in the present tense.
- Published package exports need a one-line JSDoc summary. This public repository must not include internal context in comments.

### Never write

- Code narration, provenance/history, evidence trails, ticket IDs as provenance, or meta-commentary on code shape. A ticket ID belongs only in a `TODO(CLI-1234):` or when no ADR exists and the ticket is the only home for a decision.
- Restatements of docs, or section banners. Link to maintained docs instead.
- ALL-CAPS emphasis or words such as “deliberately”, “crucially”, and “exactly”.

Tests should carry intent in their names; comments only explain non-obvious fixture setup. Keep
tool directives and tool-facing JSDoc tags, and give every lint disable a short reason after `--`.
A source file whose comment lines exceed a quarter of its code lines should move prose into docs.

## Pull requests

Use conventional-commit titles: `<type>(<scope>): <subject>`. Valid scopes are listed in
[`commitlint.config.js`](commitlint.config.js); keep its list synchronized with the mirrored
scope list in [the PR lint workflow](.github/workflows/lint-pull-request.yml). Non-release changes use `chore`, `docs`, `test`,
or `ci` rather than release-triggering types. Do not put validation,
test plans, or check lists in PR descriptions. Public PRs, issues, and code comments must omit
internal metrics (percentages, ratios, or relative changes are fine), vendor/legal/pricing/strategy
details, and competitor names; protocol identifiers such as user-agent strings are fine. Keep
internal context in Linear.

## Branches and releases

Non-breaking PRs target `develop`. Breaking PRs target `next` with a `type(scope)!:` title; the PR
title lint rejects `!` titles on any other base. `v*.x` maintenance branches take only security
fixes and fixes for fundamentally broken behaviour, through `hotfix/*` or `backport/*` PRs. If a
change touches release infrastructure and a `v*.x` branch exists, flag that it needs a cherry-pick
to each active `v*.x`; the paths are listed in the runbook. A stable fix that cannot wait for the
weekly deploy is a `hotfix/*` PR into `main` titled `fix`, `perf`, or `revert`; there is no
rollback. For any release, hotfix, major cut, or maintenance task, follow
[the release process](apps/cli/docs/release-process.md).

## Refactoring

Internal unreleased APIs may be simplified or reshaped; move responsibility to the correct owner
and delete obsolete helpers, shims, and parallel paths instead of preserving compatibility
scaffolding. Protect shipped interfaces and valuable persistent data; update consumers, tests, and
docs when interfaces, ownership, or lifecycle changes.
Base designs on consumer requirements and documented invariants rather than inherited code
structure. Justify additional complexity with a current need or documented contract; prefer explicit
limitations over speculative machinery while preserving required safeguards.

## Test quality

- Write focused tests that read as stories: arrange, act, assert.
- Assert behavior that matters to consumers, not implementation details. Prefer real parsers and observable outcomes over source-text or registry checks. Exercise shared contracts across supported implementations.
- Make assertions meaningful: establish prerequisites, check specific failures, and choose matchers that express the intended contract.
- Keep setup concise with small fixtures. Accept some duplication rather than introducing unnecessary test abstractions.

Follow the [test-audit skill](.agents/skills/test-audit/SKILL.md) whenever a test is written,
changed, or reviewed: it gates new tests before they land and audits existing ones for redundant,
mock-driven, or implementation-coupled coverage.

Name tests `*.unit.test.ts`, `*.integration.test.ts`, or `*.e2e.test.ts`; colocate them with source.
Use `tests/` for shared helpers. For CLI commands, unit-test complex pure logic, integration-test
handlers and feature matrices with realistic dependencies, and reserve E2E for one to three
golden-path subprocess workflows. Handler integration is the default for command behavior. Assert
resulting state and user-visible behavior, not mock call details. See
[`login.integration.test.ts`](apps/cli/src/commands/login/login.integration.test.ts) and
[`login.e2e.test.ts`](apps/cli/src/commands/login/login.e2e.test.ts); E2E uses
[`tests/helpers/cli.ts`](apps/cli/tests/helpers/cli.ts) and `runSupabase()`.

Keep tests flake-resistant:

- Subscribe before triggering a transition; use observable readiness/completion, never sleeps or polling delays for propagation, startup, cancellation, cleanup, or port release. Timeouts are guards; use controlled clocks or fake timers for timing semantics.
- Assume file-level parallelism: use unique IDs, roots, process markers, and derived resources; never disable parallelism globally.
- Never release and reuse an ephemeral port or assume a released endpoint is a dead backend; own a refusal listener or inject the failure.
- Require subprocess readiness and stdout/stderr diagnostics; clean up only exact owned resources and verify the cleanup required by the contract. Reproduce and stress flake fixes, then repeat the green case.

## Maintaining instructions

Add instructions only for recurring mistakes or non-obvious repository constraints. Update an
existing rule before adding another; prefer links to maintained sources over copied examples.
