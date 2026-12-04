# Supabase

Bun monorepo with workspaces under `apps/` and `packages/`. `pnpm` is the package manager; use
`pnpm <script>`, never `bun run` or `npm run`.

This file holds only what automated checks cannot catch. `pnpm check:all` (lint, format, knip,
types, workflows, `tools/repo-policy.ts`) and the guard tests own everything mechanical; when one
fails, its message is the rule.

## Naming

`CliConfig` is the local config document, `ProjectConfig` is the hosted-project subset, and
`CliSettings` is CLI runtime settings. Use `Cli*` for local checkout concepts, bare `Project*` for
hosted concepts, and a family-neutral name when a symbol spans both. See the
[naming ADR](docs/adr/0020-config-naming-vocabulary.md).

## Effect

Always use the [Effect skill](.agents/skills/effect/SKILL.md) when writing or changing code, and
read the references relevant to the task before editing. Write all TypeScript runtime code in
Effect; Promise-returning APIs are allowed only as package exports for consumers that do not use
Effect. The skill is authoritative for Effect coding practices when repository instructions
conflict.

`vendor/effect/` is the Effect source at the pinned version. Read it, starting with
`vendor/effect/LLMS.md`, for APIs and idioms instead of guessing or searching the web. Never edit
it.

Give code that does I/O (HTTP, SQL, filesystem beyond a small read, child processes, containers,
waits) or millisecond-scale work a named span (`Effect.fn("Area.operation")`, or
`Effect.withSpan("<command>.<phase>")` for handler phases) and annotate outcomes that help
debugging. Keep `Effect.fnUntraced` for pure helpers and per-item loop bodies. Follow the
[tracing conventions ADR](docs/adr/0027-cli-tracing-conventions.md) for naming, attribute rules,
and what never to record.

## Validation

Keep the local loop fast; full CI runs for ready PRs targeting `develop`.

- Run the type, lint, and format checks plus the affected unit and integration tests for what you
  changed. `pnpm test` includes full E2E; use `pnpm run test:unit` and
  `pnpm run test:integration` with affected test files instead.
- Broaden to `pnpm check:all` when shared behavior or runtime wiring changes. Run targeted E2E
  when the subprocess boundary matters, and full E2E only on explicit request.
- Fix failures the change caused and report unresolved blockers. Investigate unexpected failures
  without expanding the task into unrelated repairs.
- Do not use production `as` casts to silence type errors.

## Independent review

For substantial redesigns, use an available independent reviewer at the design stage, after a
meaningful implementation boundary, and for the final code and tests. Stop at consensus; report
unresolved decisions and continue only work that does not depend on them. Review never replaces
execution evidence.

## Comments

Code states what happens; a comment states only the why that the code cannot carry: an invariant
the types cannot express, an external quirk, a decision that would otherwise read as a bug, or a
pointer to an ADR or upstream issue. Most code needs none. Describe behavior in the present
tense, with no narration, history, or restated docs. Published package exports need a one-line
JSDoc summary. This repository is public: keep internal context out of comments.

## Pull requests

Use conventional-commit titles. Non-release changes use `chore`, `docs`, `test`, or `ci` rather
than release-triggering types. Do not put validation, test plans, or check lists in PR
descriptions. Public PRs, issues, and comments omit internal metrics (ratios are fine),
vendor/legal/pricing/strategy details, and competitor names; keep internal context in Linear.

Non-breaking PRs target `develop`; breaking PRs target `next` with a `type(scope)!:` title. For
any release, hotfix, major cut, or `v*.x` maintenance task, follow
[the release process](apps/cli/docs/release-process.md).

## Refactoring

Internal unreleased APIs may be reshaped: move responsibility to the correct owner and delete
obsolete helpers, shims, and parallel paths instead of keeping compatibility scaffolding. Protect
shipped interfaces and persistent data. Justify added complexity with a current need; prefer an
explicit limitation over speculative machinery.

## Tests

Follow the [test-audit skill](.agents/skills/test-audit/SKILL.md) whenever a test is written,
changed, or reviewed.

- Unit-test complex pure logic, integration-test handlers with realistic dependencies, and keep
  E2E to one to three golden-path subprocess workflows per command. Handler integration is the
  default for command behavior.
- Assert resulting state and user-visible behavior, not mock call details or source text.
- Subscribe before triggering a transition and wait on observable readiness, never sleeps. Use
  controlled clocks for timing semantics.
- Assume file-level parallelism: unique IDs, roots, and derived resources. Never release and
  reuse an ephemeral port.

## Maintaining instructions

Add an instruction only for a recurring mistake no check can catch, and prefer a new check. The
instruction files have byte budgets in `tools/repo-policy.ts`.
