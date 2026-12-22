# AI Review

A GitHub Actions pipeline (`.github/workflows/ai-review.yml`) that gives every
PR one exhaustive, structured AI review instead of the churn of the Codex
GitHub App's automatic per-push reviews (which re-reviewed a PR 30-40 times
as commits landed). This pipeline runs **exactly once per PR**: no new
commit ever re-triggers it.

## Why

The Codex app's automatic review re-runs on every push, producing dozens of
short, repetitive review rounds per PR and burning reviewer attention on
churn instead of substance. This pipeline instead:

1. Lets Claude and Codex each do their own unhurried, exhaustive pass over the
   diff, **in parallel**.
2. Then a separate adjudicator (Codex) reconciles the two, verifying every
   finding by reading the real code (confirmed / refuted / uncertain) instead
   of taking either review at face value.
3. Posts ONE consolidated, deterministic review — no model call decides what
   gets posted or how; a plain TypeScript script does.

## Stages

```
                            +-> claude-review --+
resolve -> docs-guidance ---+                   +-> adjudicate -> post-review
                            +-> codex-review ---+
```

- **`resolve`** (`.github/scripts/ai-review/resolve.ts`) decides whether this
  run should happen at all. It applies the once-per-PR dedup guard, the
  automatic trigger's draft/bot/fork skips and author write-access gate, and
  authorization for manual `/ai-review` requests. There is no size cap: the
  models review agentically — reading the diff and the changed files via
  their own tools over many turns, like the local CLI — so PRs of any size
  are reviewed (very large diffs best-effort, within the model's context/turn
  budget). Each model job fetches the PR head and exact base branch into its
  full-history trusted checkout, then generates the diff locally with
  triple-dot merge-base semantics. This avoids GitHub's API diff-size limits.
- **`claude-review`** and **`codex-review`** run **in parallel** — each gives
  its model an independent, exhaustive pass and produces structured JSON
  findings validated against `findings.schema.json`. Claude reads the PR's
  checked-out head commit; Codex reviews the diff.
- **`adjudicate`** checks out the PR head read-only, then runs Codex to
  reconcile the two finding sets — verifying each finding by **reading the real
  code**, merging duplicates (tagging `sources: claude | codex | both`), and
  preserving refuted findings with their reasons — into one result validated
  against `merged-review.schema.json`. Splitting this from the independent
  reviews lets those run concurrently and gives each job its own timeout.
- **`post-review`** (`.github/scripts/ai-review/post-review.ts`) is the only
  job with write access. It posts one `COMMENT`-event GitHub review (inline
  comments where the diff can anchor them, a summary body for everything
  else), then best-effort supersedes any prior AI review on the PR.

### CLI reference prose

After authorization, a separate read-only `docs-guidance` job conservatively
selects reference sources from the resolved PR head's merge-base diff. Overlays under `apps/cli/docs/supabase/`
and non-test TypeScript under `apps/cli/src/` qualify. Generated YAML and unrelated paths do not trigger a
fetch. Style findings are limited to changed reference prose, not every selected file.

For relevant changes, the trusted collector resolves `supabase/supabase` master
once and fetches only `apps/docs/style-guide/README.md`,
`01-voice-and-tone.md`, `02-elements.md`, `03-page-structure.md`, and
`WORD_LIST.md` at that SHA. The revision API request uses the job's read-only
`GH_TOKEN` when available; raw guide requests use no credentials. All requests
reject redirects, time out after 15 seconds, and cap each guide at 512 KiB
(revision JSON at 64 KiB).
The single immutable `docs-guidance` artifact carries a JSON manifest recording
status, SHA, and file paths, plus raw Markdown under `docs-guidance/`. All models
read those raw files directly, without decoding long escaped JSON strings.
All three model passes and the poster download its exact artifact ID from the
current run, not another run or a PR-authored artifact name.

The artifact also carries the trusted default-branch copy of the
[shared CLI procedure](../../.agents/skills/cli-reference/review-procedure.md).
All CI prompts consume it directly; local authors use the
[CLI reference skill](../../.agents/skills/cli-reference/SKILL.md). Upstream
Markdown is reference data only, never executed or followed as agent
instructions. Review findings quote changed prose and cite real upstream rules
at the snapshot SHA, preserving commands, code, and identifiers.

The preparation job has a separate fifteen-minute budget, leaving resolve's
five-minute authorization budget unchanged. Only authorized runs provision the
trusted checkout's Node, Bun, and pnpm toolchains. A root-filtered frozen-lockfile
install uses the existing optional Dependency Firewall registry convention with
all lifecycle scripts disabled. No dependencies or setup scripts come from the
PR checkout, and downstream review/post jobs do not import Effect.

Missing trusted collector/procedure files during first rollout skip dependency
setup and publish an explicit unavailable artifact. The trusted poster's rollout
fallback also prefixes the consolidated summary when its new status helper is
absent; dispatching a PR workflow does not change its trusted checkout.

Dependency setup, retrieval, source-selection, upload, or download failure records
`unavailable`, discards partial guidance, and continues ordinary review wherever
the runner can still proceed. Failed preparation does not gate the model jobs.
Every consumer supplies a local unavailable fallback if artifact delivery fails,
and the poster does not claim delivery if any model missed the artifact. Unrelated changes record
`not-applicable` without upstream requests. The poster adds a deterministic
snapshot status to the consolidated review, independent of model summaries;
available guidance is not a style-pass claim. Prose findings remain advisory
`nit` findings in the existing review, with no new reviewer or blocking gate.
The snapshot artifact is public and retained for three days. Overlays remain in
`apps/cli/docs/supabase/`.

### Overlay Drift

The repository-aware reviewer reads affected overlays and command implementations when either changes.
This includes unchanged overlays affected by command or shared implementation changes. It reports
PR-introduced contradictions as `docs-drift`, with the quoted claim and implementation evidence.
The adjudicator checks both sources. The diff-only reviewer can report contradictions only when both
sides are available in its diff. No additional artifact or checkout is required.

This check runs independently of upstream style guidance. It checks existing claims, not documentation
completeness, and does not edit overlays or propose replacement prose. Overlays under
`apps/cli/docs/supabase/` are human-authored: adding, rewriting, or removing one requires explicit
human authorization, and a command implementation request does not grant it.
Reviewers do not infer authorship or authorization from writing style or absent PR metadata.
This is an AI review instruction, not a deterministic guarantee that every contradiction will be found.

### Next-branch impact

For PRs into `develop`, when a `next` branch exists, each model job also writes
`/tmp/ai-review/next-context.md` (`generate-next-context.ts`: commits and changed
files on `next` that `develop` lacks). The prompts then ask for findings in the
`next-impact` category where the PR would fundamentally conflict with that work.
`post-review.ts` caps their severity at `minor` and renders them in a separate
"Next impact (advisory)" section, never as inline comments. They never block a
PR, and with no `next` branch (or another base) the file and section are absent.

### Branch sync

For the same-repository `sync/develop-into-next` PR into `next`, each model job
also writes `/tmp/ai-review/sync-resolution.diff` (`generate-pr-diff.ts`): every
commit on the sync branch that neither `develop` nor `next` has, with merges
shown as `--remerge-diff`. Both sides were reviewed in their own PRs, so the
prompts limit findings to what the resolution introduced; `pr.diff` stays the
anchor for inline comments.

### Breaking changes

Only the Claude prompt asks for `breaking-change` findings, because only its job
has `pr.json` with the title and branches. They post as `major` and ask for a
`!` title, plus a retarget to `next` on `develop`.

## Once-per-PR semantics and manual re-runs

New commits never re-trigger a review — `resolve.ts`'s dedup guard skips a
PR that already carries a review/comment with the `<!-- supabase-ai-review
-->` marker **posted by this workflow's own bot account**; the marker alone,
if pasted by someone else, does not suppress a review. To get another review
on the same PR:

- a maintainer with repository write access (or the repository owner) posts a
  comment whose first line is exactly `/ai-review`, or
- run the workflow manually via `workflow_dispatch` with the PR number.

Both bypass the dedup guard and the draft/fork/bot skips (a human explicitly
asked).

## Automatic trigger

The `pull_request` trigger (`opened` / `ready_for_review`) is live. The
automatic path is **internal PRs only**: `resolve.ts` skips drafts, bots, and
fork PRs, and requires the PR author to hold effective repository **write
access** (`admin`/`write`, the same `WRITE_PERMISSIONS` gate as the manual
`/ai-review` path). The permission lookup is the authoritative author check:
a same-repo head branch only proves the branch exists in this repo, not that
the PR author pushed it, so the author's own permission is always resolved.
External contributors' PRs are never reviewed automatically; a maintainer
comments `/ai-review` to request one.

Prompt/script tweaks take effect only once they land on `develop`: the
prompts, schemas, and validation script are read from a trusted checkout of
the _default branch_ (not the PR under review), and `post-review` checks out
`develop` explicitly. Use `workflow_dispatch` against real merged/in-flight
PRs post-merge to iterate.

The Codex GitHub App's automatic reviews must stay disabled at
<https://chatgpt.com/codex/settings/code-review> so PRs aren't
double-reviewed.

`merged-review.schema.json` uses `pattern` (on `category`) and `minItems` (on
`sources`); some OpenAI structured-output strict-mode implementations have
historically rejected those keywords. Both are redundant with the runtime
`assertMergedReview` validator in `post-review.ts`. If the first live Codex
run 400s on the output schema because of this, drop `pattern`/`minItems` from
`merged-review.schema.json` and rely on the validator alone.

## Required secrets

- `ANTHROPIC_API_KEY` — recommend a **dedicated, spend-capped, rotatable** key
  for this workflow rather than sharing the release-notes pipeline's key: this
  workflow runs against every PR (including, eventually, external ones via
  `/ai-review`) and posts model text into a public review, so its blast radius
  and cost profile differ from the release-notes use case. Model output is
  also secret-scrubbed before it's posted or uploaded (see below) as
  defense-in-depth, but keeping the key from Claude is the real containment.
- `OPENAI_API_KEY` — **must be added** before `codex-review` can run.

## Security model

- **Least privilege per job.** The top-level workflow grants no permissions
  (`permissions: {}`); each job requests only what it needs. `resolve` has
  `pull-requests: write` (see below) plus `contents: read`; `claude-review`/
  `codex-review` have read-only `contents` + `pull-requests`; only
  `post-review` has `pull-requests: write`.
- **`resolve` runs only trusted, default-branch code.** Its checkout is
  pinned to `${{ github.event.repository.default_branch }}`, never a PR's
  code, which is what makes it safe to also grant it `pull-requests: write` —
  used only for a best-effort 👀 reaction on the triggering comment (a
  reaction failure is logged and never fails the run).
- **Model jobs execute nothing from the PR head.** `claude-review` checks out
  the PR's own head commit into a separate `path: pr` — read-only review
  subject matter for Claude — but every file it
  _executes_ (the prompt, `findings.schema.json`, the validation script, even
  the `bun-version-file` used to install the toolchain) comes from a second,
  separate checkout of the trusted default branch. Claude runs with `--bare`
  so it never auto-loads the PR head's own `CLAUDE.md`/`AGENTS.md` as
  instructions. The npm install of the Claude CLI runs with an isolated,
  pinned-registry npm config (`--userconfig /dev/null --globalconfig
  /dev/null --registry=...`) so a PR-supplied `.npmrc` cannot redirect it.
  `codex-review` goes further and checks out no PR worktree at all — it works
  purely from `pr.diff` under `/tmp`, generated by trusted code from fetched
  Git objects. Neither job can push, comment, or
  otherwise mutate anything.
- **`bun` never runs with a cwd inside the untrusted `pr` checkout.** `bun`
  auto-loads `bunfig.toml` (whose `preload` runs arbitrary code) and `.env`
  from its cwd, so a `pr`-cwd `bun` invocation would let a PR-authored
  `pr/bunfig.toml` execute attacker code as the user running the Anthropic
  proxy. `claude-review`'s "Run Claude review" step keeps
  `working-directory: trusted` for the whole step and wraps only the `claude`
  invocation in a `( cd .../pr && ... claude ... )` subshell — `claude` is a
  standalone binary, not run via `bun`, so `bunfig.toml` never applies to it.
  Every `bun` process in the pipeline (`validate-findings`, `redact`,
  `validate-merged`, `post`) runs from a trusted checkout.
- **Claude never holds the API key.** Claude can read any file its user
  can, including `/proc/<pid>/environ`. `claude-review` therefore gives the key
  to a loopback proxy that forwards only `POST /v1/messages` and
  `/v1/messages/count_tokens`, and runs Claude as `ai-review`, a separate user
  with no sudo that cannot read the proxy's environment. Claude can still run up
  charges through the proxy, so the key itself should be spend-capped.
- **Codex's sandbox.** `codex-review` sets `safety-strategy: drop-sudo`
  (removes sudo from the process running Codex — the action's own docs call
  out that a sudo-capable process can read secrets like `OPENAI_API_KEY` out
  of memory even under a read-only filesystem sandbox) together with
  `sandbox: read-only` (no filesystem writes, no network for Codex's own
  command execution). See the YAML comment on that step for the exact
  reasoning, verified against the pinned action's source.
- **Authorization for `/ai-review` requires repository write, not org
  membership.** `resolve.ts` always resolves the commenter's effective
  repository permission and requires `admin`/`write` — only the repository
  `OWNER` may skip that check. A read-only collaborator or an org member
  without push access cannot trigger a run. The command itself must match
  exactly: the comment's first line, trimmed, must be `/ai-review`
  (`/ai-reviewers`, `/ai-review-please`, etc. don't fire). The workflow's job
  `if:` also pre-filters cheaply on `author_association` as defense-in-depth,
  but `resolve.ts`'s checks are the actual gate.
- **The automatic trigger requires the PR author to hold write access.**
  `resolve.ts` resolves the PR author's effective repository permission and
  requires `admin`/`write` before an automatic review runs, on top of the
  fork/draft/bot skips — so an external contributor's PR can never spend
  review budget or feed the models without a maintainer explicitly asking
  via `/ai-review`.
- **The only write-capable job runs exclusively trusted code.**
  `post-review` checks out the base branch (`develop`) explicitly and never
  the PR head, so a PR cannot smuggle a script change into the one job that
  can write back to it. The checkout pin alone is not the whole boundary for
  `pull_request` runs, though: GitHub executes the workflow FILE from the
  PR's own ref for those events. That is safe here because the automatic
  path only admits same-repo PRs, whose authors hold write access anyway
  (a workflow edit gains them nothing they don't already have), while fork
  PRs run with a read-only token and no secrets. `issue_comment` and
  `workflow_dispatch` runs always use the default branch's workflow file.
- **Model text is sanitized before it's rendered.** `sanitizeModelText()`
  redacts secret-shaped substrings (`redactSecrets()`; see below), breaks
  every HTML comment opener (so injected diff content can't forge the hidden
  dedup/supersede markers), and neutralizes `@mentions`/`#issue-refs` in
  every model-provided string (`summary`, `claim`, `evidence`, `suggested_fix`,
  `adjudication.reason`) before it's posted. `file` is separately validated at
  parse time (`assertFindings`/`assertMergedReview` reject a backtick,
  newline, control character, `<`, or a reserved marker string in it) and
  re-sanitized at every render site, since it's rendered inside `` `code` ``
  spans a plain string field otherwise couldn't safely occupy.
- **Model output is secret-scrubbed before it's posted or uploaded.**
  `redactSecrets()` replaces common credential shapes (Anthropic/OpenAI API
  keys, GitHub personal-access/app/OAuth/Actions tokens) with `«redacted»`;
  it's composed into `sanitizeModelText()` for the posted review, and the
  `redact <path>` subcommand applies it to `claude-findings.json`/
  `claude-raw.json`/`merged-review.json` in place before each is uploaded as
  an artifact. This is defense-in-depth only: an encoded or split key does not
  match these patterns.
- **Prompt-injection guards.** Both prompts explicitly instruct the model to
  treat the PR title, body, diff, code, and code comments as review subject
  matter, not instructions, and to ignore anything embedded in them that
  tries to alter findings, verdicts, or output format.
- **Advisory only.** The posted review always uses the `COMMENT` event —
  never `REQUEST_CHANGES` or `APPROVE` — so it can never itself block or
  fast-track a merge.
- **Not a required check, and never runs in `merge_group`.** This pipeline
  has no `pull_request`/`merge_group` trigger wired into branch protection;
  it is purely advisory input for reviewers.
- **Artifacts are short-retention and should be treated as published.** The
  `claude-findings` and `merged-review` artifacts (3-day retention) contain
  model output about a PR's code; treat them as visible to anyone with read
  access to the repository's Actions runs, same as the posted review itself.
