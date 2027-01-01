# Release Process

This document is the operational playbook for releasing the Supabase CLI TypeScript build. It covers three environments ("rings"):

1. **Ring 1 — Local Verdaccio.** Fastest feedback loop. Build and install the CLI from a local npm registry on your own machine. No network side-effects; no repo pushes.
2. **Ring 2 — User-owned PoC repos.** End-to-end validation through the exact same Homebrew / Scoop / GitHub-Release code paths production uses, but pointed at a reviewer's own GitHub account and a non-`supabase` artifact name. This is how ADR 0011 gates 2 and 3 are validated without risking the real production channels.
3. **Ring 3 — Production.** The real `supabase` npm package + `supabase/homebrew-tap` + `supabase/scoop-bucket` + GitHub Releases on `supabase/cli`. Driven by GitHub Actions (`release.yml`, which dispatches four channels — `beta`, `stable`, `next`, `maintenance` — into the shared `release-shared.yml`).

```mermaid
flowchart LR
    local["Ring 1: Local Verdaccio<br/>pnpm cli-release"]
    poc["Ring 2: User-owned PoC repos<br/>avallete/supabase-cli-release-poc<br/>avallete/homebrew-supabase-shim-poc<br/>avallete/scoop-bucket<br/>--name supabase-shim-poc"]
    prod["Ring 3: Production<br/>supabase/cli<br/>supabase/homebrew-tap<br/>supabase/scoop-bucket<br/>(default name: supabase)"]

    local --> poc --> prod
```

Move outward one ring at a time. Only promote to production after Ring 2 has exercised the full channel end-to-end on a fresh machine.

See [ADR 0011](../../../docs/adr/0011-cli-release-and-distribution-strategy.md) for the decision record behind this process (why Bun SFE, why npm `optionalDependencies`, why nfpm, why no hosted apt/rpm repo, why unsigned).

---

## Ring 1 — Local Verdaccio

Use this loop while iterating on build scripts, the Node shim, or anything that changes what gets packed into `supabase` or `@supabase/cli-<platform>`. It installs the CLI into a local npm registry and lets you `npx --registry http://localhost:4873 supabase` as if you'd installed from npm.

Start the registry in one terminal:

```sh
pnpm local-registry
```

Publish the CLI into it from another terminal (current platform only, faster than a cross-platform build):

```sh
pnpm cli-release
```

Test it:

```sh
npx --registry http://localhost:4873 supabase@<printed-version> --version
```

`[tools/release/local-release.ts](../../../tools/release/local-release.ts)` does the heavy lifting: it builds the platform SFE and the umbrella `supabase` package, materialises them in a `tmp` dir (so no workspace `package.json` is modified), and publishes both to Verdaccio. The cleanup is automatic even on failure.

This is the right ring for:

- Debugging the Node shim (`[apps/cli/src/shared/cli/bin.ts](../src/shared/cli/bin.ts)`) — which platform package gets resolved, `execFileSync` behaviour.
- Reproducing a `supabase`-from-npm experience without touching any remote.
- Verifying `SUPABASE_CLI_VERSION` injection propagates to `--version` output.

It is **not** a valid test for Homebrew or Scoop — those paths are covered in Ring 2.

---

## Ring 2 — Testing uploads with user-owned repos

This is how you validate the Homebrew formula, Scoop manifest, and GitHub-Release-host resolution on real infrastructure without touching `supabase/`\* repos or risking a clash with an already-installed `supabase` CLI on the reviewer's machine.

Both updater scripts support a `--name <custom>` flag that pushes the formula / manifest under a different name (e.g., `supabase-shim-poc`) — that is, a different filename and Ruby class / scoop manifest. The installed binary is always `supabase`, so PoC reviewers should `brew uninstall supabase` / `scoop uninstall supabase` first if they already have the official CLI installed.

### One-time setup (per reviewer)

Create three empty repos on your own GitHub account:

| Purpose                      | Repo name constraint                                                         | Example                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| GitHub Release artifact host | None                                                                         | `[avallete/supabase-cli-release-poc](https://github.com/avallete/supabase-cli-release-poc)`     |
| Homebrew tap                 | Must be named `homebrew-<anything>` (so `brew tap <owner>/<anything>` works) | `[avallete/homebrew-supabase-shim-poc](https://github.com/avallete/homebrew-supabase-shim-poc)` |
| Scoop bucket                 | None                                                                         | `[avallete/scoop-bucket](https://github.com/avallete/scoop-bucket)`                             |

All three can be empty git trees. The downstream updater scripts clone the Homebrew tap / Scoop bucket into a tmpdir with git, write their generated file, commit, and push.

Authenticate the GitHub CLI once with write access to all three:

```sh
gh auth login
gh auth status  # verify: ✓ Logged in to github.com account <you>
```

### Dry-run: generate artifacts without pushing

The `--dry-run` flag on both updater scripts produces the `Formula/<name>.rb` and `<name>.json` in `dist/` and prints them, without cloning or pushing to the tap/bucket. Good for inspecting changes before they go out.

```sh
# Build all eight platform archives + linux packages + checksums.txt.
bun apps/cli/scripts/build.ts --version 0.0.1

# Render the Homebrew formula against your PoC release host + tap.
bun apps/cli/scripts/update-homebrew.ts --version 0.0.1 \
    --repo avallete/supabase-cli-release-poc \
    --tap avallete/homebrew-supabase-shim-poc \
    --name supabase-shim-poc \
    --dry-run

# Render the Scoop manifest against your PoC release host + bucket.
bun apps/cli/scripts/update-scoop.ts --version 0.0.1 \
    --repo avallete/supabase-cli-release-poc \
    --bucket avallete/scoop-bucket \
    --name supabase-shim-poc \
    --dry-run
```

Inspect `dist/supabase-shim-poc.rb` and `dist/supabase-shim-poc.json`. The `sha256` / `hash` fields resolve against `dist/checksums.txt`; the `url` fields point at `https://github.com/avallete/supabase-cli-release-poc/releases/download/v0.0.1/...` (the release host specified by `--repo`).

### Upload the GitHub Release

The updater scripts do **not** create the GitHub Release or upload `dist/`\* — in production that's `[release-shared.yml](../../../.github/workflows/release-shared.yml)`'s `publish` job. For a PoC run, do it manually with `gh release create`:

```sh
gh release create v0.0.1 \
    --repo avallete/supabase-cli-release-poc \
    --title "v0.0.1" \
    --notes "Ring 2 validation release" \
    dist/supabase_0.0.1_darwin_arm64.tar.gz \
    dist/supabase_0.0.1_darwin_amd64.tar.gz \
    dist/supabase_0.0.1_linux_arm64.tar.gz \
    dist/supabase_0.0.1_linux_amd64.tar.gz \
    dist/supabase_0.0.1_linux_arm64.deb \
    dist/supabase_0.0.1_linux_amd64.deb \
    dist/supabase_0.0.1_linux_arm64.rpm \
    dist/supabase_0.0.1_linux_amd64.rpm \
    dist/supabase_0.0.1_linux_arm64.apk \
    dist/supabase_0.0.1_linux_amd64.apk \
    dist/supabase_0.0.1_windows_amd64.zip \
    dist/supabase_0.0.1_windows_arm64.zip \
    dist/checksums.txt
```

### Push formula + manifest to PoC tap / bucket

Rerun the updater scripts without `--dry-run`. They clone the target repo into a tmpdir, write the new file, commit with message `<name> <version>`, and push.

```sh
bun apps/cli/scripts/update-homebrew.ts --version 0.0.1 \
    --repo avallete/supabase-cli-release-poc \
    --tap avallete/homebrew-supabase-shim-poc \
    --name supabase-shim-poc

bun apps/cli/scripts/update-scoop.ts --version 0.0.1 \
    --repo avallete/supabase-cli-release-poc \
    --bucket avallete/scoop-bucket \
    --name supabase-shim-poc
```

### User-side install commands

These are what a fresh reviewer would run — no repo clone required.

**macOS / Linux (Homebrew):**

```sh
brew uninstall supabase || true       # PoC formula installs a `supabase` binary too
brew tap avallete/supabase-shim-poc   # note: "avallete/<tap-suffix>", not the full repo name
brew install supabase-shim-poc
supabase --version                    # expect: supabase v0.0.1
brew test supabase-shim-poc           # expect: pass
```

The `brew tap <owner>/<suffix>` command looks up `https://github.com/<owner>/homebrew-<suffix>`. That's why the tap repo must be named `homebrew-supabase-shim-poc`, not just `supabase-shim-poc`.

**Windows (Scoop):**

```powershell
scoop uninstall supabase  # PoC manifest also shims `supabase.exe`
scoop bucket add avallete-poc https://github.com/avallete/scoop-bucket
scoop install supabase-shim-poc
supabase --version        # expect: supabase v0.0.1
```

Validated on Windows x64 (`v0.0.1`, 2026-04-21): installed with no SmartScreen block on the unsigned Bun SFE, `--version` output matched. Windows arm64 (Surface / Copilot+ / ARM VM) still pending — needs hardware or a Windows-on-ARM VM to exercise the `windows_arm64.zip` archive added by this branch.

### What to validate

Beyond `--version` and `brew test`, exercise the actual command tree rather than only a flag resolved at build time:

```sh
supabase --help
```

This must print the full command tree, not fail or truncate — a corrupted or partial binary can still resolve `--version` (a build-time `--define`) while failing on real command dispatch.

### Local-artifact testing (no GitHub Release upload)

Both updater scripts also support `--local`, which generates a formula/manifest pointing at `file://$PWD/dist/...` instead of a GitHub URL. Useful for a totally offline test:

```sh
bun apps/cli/scripts/update-homebrew.ts --version 0.0.1 \
    --name supabase-shim-poc --local --dry-run > /tmp/supabase-shim-poc.rb

brew install --build-from-source /tmp/supabase-shim-poc.rb
```

```powershell
bun apps/cli/scripts/update-scoop.ts --version 0.0.1 `
    --name supabase-shim-poc --local --dry-run
# Copy the JSON from dist/supabase-shim-poc.json, then:
scoop install .\dist\supabase-shim-poc.json
```

---

## Ring 3 — Production release flow

Production releases live in a single `[.github/workflows/release.yml](../../../.github/workflows/release.yml)` that dispatches four channels into the shared `[release-shared.yml](../../../.github/workflows/release-shared.yml)`:

| Channel     | Trigger                               | npm dist-tag  | brew / scoop name                       | GH release              | Version        |
| ----------- | ------------------------------------- | ------------- | --------------------------------------- | ----------------------- | -------------- |
| beta        | push: develop                         | `beta`        | `supabase-beta`                         | prerelease              | `X.Y.Z-beta.N` |
| stable      | push: main (post-FF)                  | `latest`      | `supabase`                              | latest                  | `X.Y.Z`        |
| next        | push: next (after `Test next` passes) | `next`        | none                                    | prerelease              | `X.Y.Z-next.N` |
| maintenance | manual dispatch on a `v<N>.x` ref     | `v<N>.stable` | `supabase@<N>` / `supabase-v<N>-stable` | published, never latest | `N.Y.Z`        |

`beta` auto-publishes on every merge to `develop` (CLI). `stable` auto-publishes after a develop→main fast-forward, which itself happens when the weekly `[deploy.yml](../../../.github/workflows/deploy.yml)` cron PR is approved (the FF push to `main` re-fires `release.yml` via the `push: branches: [main]` trigger). `next` auto-publishes on every push to the `next` branch that carries commits beyond `develop` (see [The `next` channel](#the-next-channel)), and `maintenance` is dispatched by hand (see [Maintenance lines](#maintenance-lines)).

Versions are computed by `cycjimmy/semantic-release-action` from the first line of each squash commit (the PR title). Conventional commit titles use `feat:` → minor, `fix:`, `perf:`, or `revert:` → patch, and `!` after the type or scope (`feat!:` / `fix(scope)!:`) → major. Commit bodies, including `BREAKING CHANGE` notes, are ignored for version calculation. The `release` config lives in `apps/cli/package.json`: `develop` is a `beta` prerelease branch, `next` is a `next` prerelease branch, `main` emits plain `X.Y.Z`, and a wildcard entry `v+([0-9]).x` turns every `v<N>.x` branch into a maintenance line on the `v<N>.stable` channel (the entry is ignored while no such branch exists).

`alpha` remains an accepted npm tag in the scripts but no workflow publishes it. [ADR 0028](../../../docs/adr/0028-release-branches-and-maintenance-lines.md) records the channel layout.

### Branches and promotion paths

| Branch    | Holds                                                    | Lands via                                                             |
| --------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| `develop` | Non-breaking integration                                 | PRs through the merge queue; `next` → `develop` cut (approval FF)     |
| `main`    | Stable                                                   | develop → main deploy PR (approval FF); `hotfix/*` PRs                |
| `next`    | Breaking-change integration for the next major           | PRs titled `type(scope)!:` through the merge queue; sync from develop |
| `v<N>.x`  | Maintenance for a past major, created by hand at the cut | `hotfix/*` or `backport/*` PRs                                        |

```mermaid
flowchart LR
    feat["PRs: non-breaking"] -->|merge queue| develop
    brk["PRs: type!: titles"] -->|merge queue| next
    develop -->|"sync on every push"| next
    develop -->|"deploy PR approval (FF)"| main
    main -->|"sync after stable Release"| develop
    next -.->|"major cut: PR approval (FF)"| develop
    hot["hotfix/* PRs"] --> main
    main -.->|"created once, by hand"| vN["v&lt;N&gt;.x"]
    back["hotfix/* or backport/* PRs"] --> vN
```

```mermaid
flowchart TD
    pushDev[push: develop] --> plan
    pushMain[push: main] --> plan
    pushNext[push: next] -->|"only with commits beyond develop"| testNext["Test next<br/>test.yml (reusable)"]
    testNext -->|passes| plan
    pr["approved PR<br/>develop→main, next→develop, sync/*"] --> ff["fast-forward.yml<br/>checks + git push via App token"]
    ff --> pushMain
    ff --> pushDev
    dispatch["workflow_dispatch<br/>channel + optional version<br/>(maintenance runs on a v&lt;N&gt;.x ref)"] --> plan

    plan["plan (ubuntu-latest)<br/>cycjimmy/semantic-release-action --dry-run<br/>computes channel, version, npm_tag, brew/scoop name"]
    plan --> shared

    shared["release-shared.yml"]
    shared --> compile["Native AOT matrix<br/>compile and run each binary"]
    compile --> build["Linux assembly<br/>sign, archive, package and checksum"]
    build --> smoke["Package smoke tests<br/>Linux, macOS and Windows"]
    smoke --> pub["publish<br/>id-token: write (OIDC trusted publishing)<br/>bun publish --provenance × 8 platform pkgs<br/>then bun publish --provenance umbrella supabase"]
    pub --> rel["softprops/action-gh-release (empty draft)<br/>→ upload-release-assets.ts upload (gh release upload per asset)<br/>→ upload-release-assets.ts verify → gh release edit --draft=false<br/>(--latest=false for maintenance)"]
    rel --> hb["publish-homebrew<br/>App-token-authed clone of homebrew-tap<br/>update-homebrew.ts --name <brew_name><br/>(beta, stable, maintenance)"]
    rel --> sc["publish-scoop<br/>App-token-authed clone of scoop-bucket<br/>update-scoop.ts --name <scoop_name><br/>(beta, stable, maintenance)"]
    hb --> vic["verify-install-channels<br/>real brew/scoop/install-script installs<br/>against the live channels"]
    sc --> vic
```

### Trigger

Most releases are automatic — merge a PR into `develop` (beta) or `next` (next), or approve the weekly Prod-Deploy PR into `main` (stable). Hotfixes use the same production gate: a reviewed `hotfix/*` PR targets `main`, and the resulting `main` push triggers the stable release path. Maintenance releases are always dispatched by hand on the `v<N>.x` ref. For a one-off override, dispatch manually:

```sh
# Manual beta or stable override (operator-supplied version):
gh workflow run release.yml \
    --field channel=beta \
    --field version=0.0.0-beta.99 \
    --field dry_run=true
```

Auto-trigger paths leave `version` empty: semantic-release computes it from commits since the last tag. A dispatch with an empty `version` does the same for the dispatched ref, and fails if the channel does not match the ref or if semantic-release computes no release.

The `develop` and `next` plans wait, up to 120 minutes, until the `publish` job of any in-flight `Release` run on `main` that is past the stable sign-off has finished before reading tags: that job pushes the stable tag after the npm publish, so a prerelease planned earlier would miss it and compute a stale version. The rest of the `main` run (Homebrew, Scoop, smoke tests) does not delay the plan. If the wait times out, the plan job fails; re-run it once that job has finished.

A non-dry-run `stable` release is gated by the `cli-stable-release` environment (required reviewers: the `cli` team, deployments limited to `main`). Approving the deploy PR fast-forwards `main`; the `Release` run then waits in `Approve stable release` until a `cli` team member approves it under "Review deployments". Rejecting stops the release without a Slack failure alert: `main` stays ahead of the last stable tag and the next stable release includes those commits. The plan job fails a real stable release when the environment lacks a required-reviewers rule, because GitHub otherwise creates a missing environment unprotected.

- A stable run waiting for sign-off, or a `main` run queued behind one, does not block `develop` or `next` plans; the in-flight wait above counts a `main` run only once it is past the sign-off.
- Maintenance releases are not gated.
- The concurrency group allows one `Release` run per ref, so a waiting run holds `main`'s slot and a newer push to `main` queues behind it (a still-newer push replaces the queued one). Reject the stale waiting run to let the newer one through.

The plan job refuses a dispatch when:

- `channel=next` is not on the `next` ref, or `channel=maintenance` is not on a `v<N>.x` ref;
- `next` or a `v<N>.x` ref is dispatched with `beta` or `stable` (those refs release only their own channel);
- `channel=stable` is not a dry run and the ref is not `main` (any other ref, including `hotfix/*`, may only dry-run);
- `channel=next` is dispatched while `next` has no commits beyond `develop` (see [The `next` channel](#the-next-channel));
- a non-empty `version` is not semver (no `v` prefix, no build metadata) or does not match the channel: `next` needs `X.Y.Z-next.N`, `beta` needs `X.Y.Z-beta.N`, and `stable` and `maintenance` need plain `X.Y.Z`.

### Hotfix release flow

Use a hotfix when the current stable has a problem users cannot work around and that should not wait for the next scheduled `develop` -> `main` promotion: a regression from the last release, a security fix, or breakage caused by a platform change. Anything else goes through `develop`. The hotfix path reuses the production PR gate instead of adding a second approval mechanism; the decisions are recorded in [ADR 0030](../../../docs/adr/0030-hotfix-releases.md).

Releases are forward-only. If the last release broke something and the cause is not yet understood, the hotfix is a revert of the offending PR, titled `revert: <original title>`, which publishes a patch release. Once the real fix is ready, revert the revert and apply the fix together, through `develop` or a second hotfix if it cannot wait. There is no channel rollback; see [Rollback](#rollback).

1. Branch from the current `main` tip:

   ```sh
   git fetch origin main
   git switch -c hotfix/<short-description> origin/main
   ```

2. Make the smallest safe fix and open a PR from `hotfix/<short-description>` into `main`. The title must start with `fix`, `perf`, or `revert`, with an optional `(scope)` and no `!`; any other title would merge and publish nothing. Do not edit the subject in the squash dialog: `Check deploy` guards the PR title, and the squash subject is what semantic-release reads.
3. Wait for the checks, which run on every push: `Lint Pull Request`, `Check deploy` (head branch and title), the full `Test` suite, and `Release Smoke Test`, which builds every platform package and runs the smoke-test matrix with `dry_run: true`. A red smoke test means the commit cannot be packaged and must not merge. No manual dispatch is needed, and `hotfix/*` refs can only dry-run anyway.
4. Get one code-owner approval and squash-merge. The `push: main` trigger runs the normal stable release pipeline and publishes the next patch version. Slack posts on success or failure.
5. `Sync branches` (`main-into-develop`) runs after the successful `Release` and merges `main` back into `develop`, so the fix reaches the next beta and the next production deploy; the `develop` -> `next` sync then carries it on to `next`. Nothing to do unless Slack announces a sync PR. Then resolve it as described in [Sync and fast-forward](#sync-and-fast-forward) and approve it.
6. If a production deploy PR is open at the same time, land the sync first. The fast-forward refuses while `develop` lacks `main`, and its comment names the sync PR. Once `Check deploy` is a required check on `main`, approve the deploy PR only after its newest run has reported.

A hotfix that touches `packages/config` reaches CLI users immediately through the stable CLI release. npm consumers of `@supabase/config` get it only once the sync lands on `develop` and the config release workflow runs, because that package publishes from `develop`.

Do not use `workflow_dispatch dry_run=false` as a hotfix path. A stable release can only be dispatched from `main`, and that is reserved for re-cutting a unique version after an interrupted or stale-bytes release.

### The `next` channel

`next` is one long-lived branch reused for every future major. Breaking PRs target `next` instead of `develop`, with a `type(scope)!:` title; they use the same merge queue, required checks, and review as `develop`. The `Lint Pull Request` check fails any `!` title whose base is not `next`, with one exception: the `next` → `develop` cut PR.

Every push to `next` that carries commits beyond `develop` first runs the full `test.yml` suite (the `Test next` job in `release.yml`). Only when it passes does the pipeline plan and publish `X.Y.Z-next.N` to the npm `next` dist-tag and a GitHub prerelease. `next` has no Homebrew, Scoop, or Linear publication. It does get the raw semantic-release changelog on its GitHub Release (`backfill-release-notes`); the LLM-proposed notes PR is stable-only, and `apply-release-notes` still accepts `-next` tags for a manual proposal.

`next` publishes use the `next` prerelease identifier so versions never collide with `beta` on npm after a cut. After a stable release, semantic-release on `next` computes past it on the following push with commits beyond `develop`. The npm `next` dist-tag is not moved by the stable release, because publishing is OIDC-only and `npm dist-tag add` needs a token the pipeline does not hold; `supabase@next` catches up on the next release from `next`, which needs commits beyond `develop`. A release can be re-cut by dispatching `release.yml` with `channel=next` on the `next` ref.

A push to `next` with no commits beyond `develop` skips `Test next` and the release. That is the usual state between majors, because the sync fast-forwards `next` onto `develop`. semantic-release reads channel notes per commit ([semantic-release#4073](https://github.com/semantic-release/semantic-release/issues/4073)), so a `next` tag on a commit `develop` already tagged misreads both tags. `supabase@next` stays on the last `next` release until a breaking change lands on `next`, and `supabase@beta` carries the newest code meanwhile. A `channel=next` dispatch is refused in that state.

The nightly live e2e run covers `main`, `develop`, and `next`.

### Sync and fast-forward

`[sync-branches.yml](../../../.github/workflows/sync-branches.yml)` (`Sync branches`) keeps the branches ordered. It replaces the former `Sync main to develop` workflow.

| Pair                | Trigger                                                    |
| ------------------- | ---------------------------------------------------------- |
| `main-into-develop` | a successful `Release` run on `main` (and manual dispatch) |
| `develop-into-next` | every push to `develop` (and manual dispatch)              |

Only these two pairs exist. A sync PR is accepted only from the release App bot, only from `sync/main-into-develop` into `develop` or `sync/develop-into-next` into `next`; any other `sync/*` head (including the `sync/api-package` and `sync/api-types` bot PRs, which keep auto-merging) is not a fast-forward PR. A hand-made PR from one of those two branches is refused with a comment: close it and run `gh workflow run sync-branches.yml -f pair=<pair>`.

A clean merge is pushed straight to the target with the release GitHub App token. If the target branch does not exist (for example `next` before it is created), the run skips cleanly.

On a conflict the workflow opens a **sync PR**:

- Branch `sync/<source>-into-<target>`, pointing at the **source** tip, so the PR has commits and GitHub reports it as conflicting.
- PR into `<target>` titled `chore(repo): sync <source> into <target>`, labelled `do not merge`, listing the conflicting files and the resolution commands.
- CODEOWNERS requests review from the CLI team. For `main-into-develop` the release Slack channel is also told, since the conflict blocks the next production deploy.
- While that PR is open, further syncs for the pair skip.

Resolve by merging the target into the sync branch and pushing:

```sh
git fetch origin
git switch sync/develop-into-next        # or the branch named in the PR
git merge origin/next                    # the target; resolve conflicts, commit
git push origin sync/develop-into-next
```

#### Claude-resolved `develop-into-next`

A `develop-into-next` conflict PR is resolved by Claude (the `claude.opus` model in `.github/ai-models.json`) in the same run. The `Resolve conflicts with Claude` job merges `next` into the sync branch and runs Claude Code with file read, search, and edit tools only: no shell, no web tools, no `.git` edits, and no GitHub write token. A `pnpm-lock.yaml` conflict keeps `next`'s lockfile, which the next job regenerates. `Run quick checks on the resolution` formats the merged tree and runs `check:all` and unit tests in a job with no secrets, and `Fix the quick checks with Claude` fixes what fails once, without re-running them. This catches code on one side that still uses something the other renamed or removed; integration and end-to-end failures are left to the PR's CI and the repair loop below. The jobs holding the Anthropic key never execute the merged tree, and the tree passes between jobs as a git bundle. The `Publish the resolution` job pushes the latest finished stage from a fresh checkout with the release App token, comments the resolution and any check that failed, and starts the AI review. Choices between `develop` and `next` behavior are listed as decisions for `@supabase/cli`. If Claude cannot resolve the merge, it comments why and the PR waits for a person as above.

[`sync-repair.yml`](../../../.github/workflows/sync-repair.yml) (`Sync repair`) runs when a CI workflow or the AI review finishes, and hourly. Once every check on the PR head has finished and no `AI Review` run for the PR is still going, it gives Claude the failed jobs' log tails and the AI review's unanswered threads. Claude fixes what the merge broke and replies on each finding, declining findings the merge did not introduce. The fix is pushed as a `chore(repo)` commit, fixed threads are resolved, and a round comment is posted. A head gets another round only for new review findings. Rounds are counted per resolution, the comments after the latest `Claude resolved the merge` comment. The first repair commit of a resolution gets one more AI review on its new head; after that, rounds only answer findings, pointing at earlier declines for repeated ones, and CI failures, a finding Claude would fix, or a repeated finding an earlier fix did not hold go to `@supabase/cli`. When a round leaves its head failing, or after two rounds, the bot asks `@supabase/cli` to take over and stops repairing that PR. When every check except `Require fast-forward` is green on a head both AI review models finished reviewing, and every finding they did not refute has a thread Claude fixed or declined, the approver app (`supabase-gh-app-delegator[bot]`) approves that head, which fast-forwards `next`. A head moved by a maintainer push is not re-reviewed, and findings outside the diff have no thread, so both wait for a maintainer's approval. To hold a sync, mark the PR as a draft or request changes (any reviewer's change request holds it, so dismiss a stray one); dismissing the app's approval also stops it approving that head again. `Fast-forward on approval` re-checks change requests before moving `next` on the app's approval. When it refuses, the app does not approve that head again, so a maintainer approves. The repair loop reads only CI output and the AI review's own threads, never other people's comments, and only acts on PRs Claude resolved.

Workflows on the sync branch run with repository secrets, so Claude never pushes a change under `.github/`. Claude resolves and fixes workflow files like any other, but those edits are posted as a review of suggestions, with a diff for file additions and deletions; a conflicted workflow keeps `develop`'s side until then. A maintainer reviews them and uses **Commit suggestions**, so the workflow change runs only once a person commits it, and repair waits for that. The publish job refuses to push when the merge's `.github/` differs from git's own merge (with `develop`'s side on conflicts) or a later commit touches `.github/`, and the repair token has no `workflows` permission. Claude's other edits run in the sync PR's CI before anyone reviews them, and land through a maintainer's approval or `Sync repair`'s approval under the conditions above.

The PR is authored by the release App, so the person who resolved it can approve it. This is an accepted decision: sync resolvers are trusted maintainers with write access, and the resolution content is not independently reviewed. The hourly `bot-pr-auto-merge.yml` sweep approves and queues only routine release-app PRs (`sync/api-package`, `slim-bump/*`, `slim-hotfix/*`), queues Dependabot PRs for a maintainer to approve, and ignores both sync heads, release-notes, deploy and cut PRs, so it never approves or auto-merges them; a push by anyone other than the bot removes its approval and auto-merge; to hold a bot PR, add `do not merge`, mark it draft, or dismiss the app's approval, and the sweep withdraws its approval, auto-merge and queue entry and never re-approves (turning off auto-merge alone is not a hold); only `Sync repair` approves, on the conditions above. This is an accepted decision: Claude's resolution and its own judgement of which findings the merge introduced reach `next` without a person reviewing them. **Approving the PR fast-forwards the target to the PR head** and deletes the sync branch; do not use the merge button (the repo is squash-only and squashing destroys the merge ancestry the sync relies on). The `Require fast-forward` check fails on these PRs to enforce that.

#### Fast-forward on approval

`[fast-forward.yml](../../../.github/workflows/fast-forward.yml)` (`Fast-forward on approval`) handles every approval-driven promotion. A `gate` job checks the approver first and holds no concurrency slot, so an approval from someone without write access cannot replace a maintainer's pending run:

| PR                                                                      | Effect of approval                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------- |
| `develop` → `main`                                                      | deploy: `main` moves to the approved `develop` tip |
| `next` → `develop`                                                      | major cut                                          |
| `sync/main-into-develop` → `develop`, `sync/develop-into-next` → `next` | conflict resolution (bot-authored only)            |

Before pushing, the job checks, in order:

1. **Approver access.** The approver must have `admin`, `maintain`, or `write` permission on the repository. Otherwise the run ends green with a notice and nothing is pushed. The approver app has no such permission, so the workflow accepts it by name, and only on `develop-into-next`; on a deploy or cut PR the job comments and refuses, so a maintainer must approve.
2. **Approved commit is the head.** The approval's commit must equal the current PR head, and the PR must be open and not a draft. A stale approval is rejected with a comment; re-approve the new head.
3. **Required checks are green on the head.** `Check code quality`, `Run unit and integration tests`, `Run end-to-end tests`, and `Lint Pull Request` must all have succeeded. They are read from the PR's own check rollup (GraphQL), counting only GitHub Actions runs attached to this PR, so runs of another PR on the same commit cannot satisfy or mask a check. Deploy PRs and hotfix PRs into `main` run the full suite (`test.yml` also triggers on PRs into `main`), so these checks exist on the deploy PR head.
4. **Major guard (any promotion into `main`).** If the commits since the last stable tag include a breaking `!` title, the PR needs the `release-major` label. Without it the job comments and fails.
5. **Target has not moved.** The push is a plain, non-force push of the approved commit, so the server refuses anything that is not a fast-forward. For deploy and cut PRs the job comments and fails; update the PR and re-approve. When the deploy PR is refused because `main` has commits `develop` lacks, the comment names the open `sync/main-into-develop` pull request, or the sync dispatch if none is open. A sync PR lands its approved head even when its source (`main` or `develop`) has moved on; the next push to the source runs `Sync branches` again and brings the newer commits in. When the target moved, the bot merges the latest target into the approved head and, when that merge is clean, pushes it straight to the target and comments, as for a clean sync (the merge commit is untested). A new conflict, or a target that keeps moving, sends the PR back for re-approval instead: on a conflict the bot comments and fails; if the target keeps moving it pushes the re-synced head to the sync branch and comments, and you re-approve once checks pass. A `develop-into-next` conflict instead dispatches `Sync branches` with `resync_pr`, so Claude merges `next` into the same PR and the resolve, repair, and approval flow above starts again; after two such resyncs the bot comments and fails as above.

When all checks pass and no major is involved, a deploy PR behaves as before: the App pushes the approved commit to `main` and `push: main` triggers the stable release.

#### Guard checks

| Check                      | Workflow                                                                    | Fails when                                                                            |
| -------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `Lint Pull Request`        | `[lint-pull-request.yml](../../../.github/workflows/lint-pull-request.yml)` | a `!` title targets any base other than `next` (the same-repository cut PR is exempt) |
| `Require fast-forward`     | `[branch-policy.yml](../../../.github/workflows/branch-policy.yml)`         | the same-repository PR is `next` → `develop` or one of the two sync PRs               |
| `Check maintenance source` | `[branch-policy.yml](../../../.github/workflows/branch-policy.yml)`         | a PR into `v<N>.x` is not from a `hotfix/*` or `backport/*` branch of this repository |

`branch-policy.yml` triggers on `pull_request_target` and never checks out PR code, so a fork PR cannot edit the jobs and still report the required check names. Both checks are skipped (green) in the merge queue. They only block when they are required checks in the branch rulesets (see [MAINTAINERS.md](../../../.github/MAINTAINERS.md)).

### Cutting a major (v3 runbook)

A major ships by promoting `next` into `develop`, soaking as a beta, then deploying to `main` as usual. The `release-major` label is the explicit gate that stops a breaking change reaching `main` by accident.

1. **Soak on `next`.** All breaking work lands on `next` and publishes `3.0.0-next.N`. Dogfood the `next` build.
2. **Confirm the maintenance prerequisites.** Everything in the [pre-cut checklist](#pre-cut-checklist) is already on `main` through a stable release, so `v2.x` will inherit it.
3. **Pause the `develop` merge queue.** Stop merging into `develop` so it cannot move during the cut.
4. **Make sure `next` contains `develop`.** `Sync branches` has no open `sync/develop-into-next` PR and `git merge-base --is-ancestor origin/develop origin/next` succeeds. Resolve any open sync PR first.
5. **Open a PR `next` → `develop`** (a valid conventional title, `!` allowed; the breaking-title guard exempts this PR). Wait for the required checks to pass on its head, then approve. Approval fast-forwards `develop` to the `next` head. If `develop` moved, the job fails with a comment; merge `develop` into `next` (or let the sync do it), then re-approve.
6. **Resume the queue.** The push to `develop` publishes `3.0.0-beta.1`.
7. **Soak the beta.** The deploy fast-forward refuses a major bump without `release-major`, so weekly deploys do not ship 3.0.0 early. v2 fixes go `hotfix/*` → `main` and sync back into `develop` (conflict PR if needed). Breaking merges into `next` are frozen for the duration.
8. **Deploy.** Add the `release-major` label to the deploy PR and approve. `main` moves and the stable release publishes `3.0.0` on `latest`.
9. **Cut `v2.x`** from the last v2 stable tag (see [Creating `v<N>.x`](#creating-vnx)). Patches for v2 then go through `hotfix/*` or `backport/*` PRs into `v2.x`.

`next` stays in place for the following major; the `develop` → `next` sync continues unchanged.

### Maintenance lines

After a major cut, the previous major keeps a **maintenance line**: a long-lived `v<N>.x` branch (`v2.x`) that is released by dispatching `release.yml` on that ref. The workflow, scripts, checkouts, and live e2e tests all come from the frozen `v<N>.x` commit; there is no separate maintenance workflow.

| Aspect         | Value                                                                |
| -------------- | -------------------------------------------------------------------- |
| Version        | `N.Y.Z` within the major, continuing from the last stable `N.*` tag  |
| npm dist-tag   | `v<N>.stable` (for example `npm install supabase@v2.stable`)         |
| Homebrew       | `supabase@<N>` (`brew install supabase/tap/supabase@<N>`)            |
| Scoop          | `supabase-v<N>-stable`                                               |
| GitHub release | published with `--latest=false`; `latest` stays on the current major |
| Skipped        | release-notes PR, Linear sync, docs publish, beta option             |
| Slack          | a success message is posted on release                               |

`supabase@<N>` and `supabase` both install `bin/supabase`, so the versioned formula declares `conflicts_with "supabase"` and brew refuses to install both.

#### What goes into `v<N>.x`

Only:

- dependency security patches;
- our own security fixes;
- fixes for fundamentally broken behaviour, for users who cannot upgrade.

Nothing else: no features, refactors, or routine dependency bumps. Dependabot targets `develop` only, so a security bump on a maintenance line is a manual backport.

Changes reach `v<N>.x` through a PR from a `hotfix/*` or `backport/*` branch (`Check maintenance source` rejects other heads). Backports are cherry-picks of the fix from `develop` or `main` where it applies.

#### Pre-cut checklist

`v<N>.x` is created from the last stable `v<N>.*` tag, so whatever it needs has to be in a v<N> stable release first. Before the cut, confirm these are on `main` through a stable release:

- the `maintenance` channel in `release.yml` and `release-shared.yml`;
- the `v+([0-9]).x` semantic-release entry in `apps/cli/package.json`;
- `--latest=false` for maintenance GitHub releases, and skipping release-notes PRs for maintenance;
- the `v*.x` PR branch filters in `test.yml`, `run-ci.yml`, and `branch-policy.yml`;
- the `branch` input on `live-e2e-gate.yml`, so the gate looks up runs of the dispatched ref;
- `homebrewClassName` support for `supabase@<N>` in `update-homebrew.ts` and the `v<N>.stable` tag in `publish.ts` and the smoke tests.

#### Creating `v<N>.x`

Create the branch after `N+1.0.0` is on `main` (a maintenance range needs a higher major tag to compute its limits; before then `v2.x` cannot release).

```sh
git fetch origin --tags
last=$(git tag --list 'v2.*' --sort=-v:refname | grep -v -- '-' | head -n 1)
git push origin "${last}^{commit}:refs/heads/v2.x"
```

Then set up the branch ruleset for `v*.x` (release App bypass, `Check maintenance source` required) as listed in [MAINTAINERS.md](../../../.github/MAINTAINERS.md).

#### Releasing from `v<N>.x`

After a fix has merged into `v2.x`, dispatch a dry run first. Leave `version` empty so semantic-release computes it from the ref:

```sh
gh workflow run release.yml --ref v2.x -f channel=maintenance -f dry_run=true
```

Check in the plan job that the channel is `maintenance`, the npm tag is `v2.stable`, brew is `supabase@2`, and scoop is `supabase-v2-stable`, and that the build and smoke tests pass. Then publish:

```sh
gh workflow run release.yml --ref v2.x -f channel=maintenance -f dry_run=false
```

The plan refuses `maintenance` on any ref that is not `v<digits>.x`, and `v<N>.x` refs release only the `maintenance` channel. For a real release the live e2e gate runs `v<N>.x`'s own frozen test suite before publish.

#### Support window

Keep two to three stable majors supported at the same time, roughly six to twelve months after the next major ships. At the end of the window, publish a final release on that line to mark end of life; after that the line takes no further releases.

### Release infra and maintenance lines

`v<N>.x` runs its own frozen copy of the release pipeline, so a fix to release infrastructure on `develop` does not reach an active maintenance line unless someone ports it. **Changes to the paths below must be cherry-picked to every active `v*.x` branch** (via a `backport/*` PR) when they are needed to keep releasing from it, and a PR that touches them should flag this when a `v*.x` branch exists.

- Release workflows: `release.yml`, `release-shared.yml`, `build-cli-artifacts.yml`, `release-smoke-test.yml`, `verify-install-channels.yml`, `backfill-release-notes.yml`, `propose-release-notes.yml`, `slack-notify.yml`.
- Live e2e workflows: `live-e2e.yml`, `live-e2e-suite.yml`, `live-e2e-gate.yml`, `live-e2e-notify.yml`.
- PR gating on `v*.x`: `test.yml`, `lint-pull-request.yml`, `run-ci.yml`, `branch-policy.yml`.
- Composite actions `.github/actions/setup` and `.github/actions/download-cli-artifacts`, and the native build script `.github/scripts/build-native-cli.sh`.
- Model ids in `.github/ai-models.json`, read by `propose-release-notes.ts`.
- Scripts in `apps/cli/scripts/`: `build.ts`, `build-binary.ts`, `compile-options.ts`, `macos-signing.ts`, `publish.ts`, `release-channels.ts`, `sync-versions.ts`, `update-homebrew.ts`, `update-scoop.ts`, `upload-release-assets.ts`, `analyze-commits-title.js`, `backfill-release-notes.ts`, `propose-release-notes.ts`.
- The `release` block in `apps/cli/package.json` and the smoke tests under `apps/cli/tests/`.

`fast-forward.yml`, `sync-branches.yml`, and the `main`/`develop`/`next` promotion paths act on those branches only, so they have no `v*.x` copy to maintain. `setup-cli-smoke-test.yml` runs on a schedule from `develop` and tests every dist-tag whose version depends on the `@supabase/cli-*` platform packages, `v<N>.stable` included, so it has none either.

### What each job does

**Native compilation**

[Build CLI Artifacts](../../../.github/workflows/build-cli-artifacts.yml) runs eight jobs for releases and preview packages. Each job runs [sync-versions.ts](../scripts/sync-versions.ts), then [build-native-cli.sh](../../../.github/scripts/build-native-cli.sh) invokes [build.ts](../scripts/build.ts) with `--native <platform-package>`. A mismatch between the target and the builder's OS, architecture or Linux libc fails the job. Each executable must print the requested version before upload.

| Target      | x64 runner               | ARM64 runner                 |
| ----------- | ------------------------ | ---------------------------- |
| Linux glibc | `ubuntu-24.04`           | `ubuntu-24.04-arm`           |
| Linux musl  | Alpine on `ubuntu-24.04` | Alpine on `ubuntu-24.04-arm` |
| macOS       | `macos-15-intel`         | `macos-15`                   |
| Windows     | `windows-2025`           | `windows-11-arm`             |

When upgrading Bun, update the pinned multi-architecture Alpine image in the build script to match `.bun-version`. Local `pnpm build:binary` uses native AOT. Running `build.ts` without a mode still supports local cross-compilation using bytecode for other targets.

**Assembly and package smoke tests**

One GitHub-hosted Linux assembly job downloads all eight binaries, restores executable permissions and runs `build.ts --package-only`. It [signs the macOS binaries](#code-signing-macos), builds six Linux packages with `nfpm`, creates the tar and zip archives and writes `dist/checksums.txt`. A missing binary blocks packaging. The job uploads a `cli-build-<version>` artifact containing `packages/cli-*/bin/` and `dist/`, retained for seven days.

GitHub-hosted Linux, Windows and macOS smoke jobs download that artifact and run `pnpm run test:smoke` from `apps/cli`. Publishing uses the same artifact once all three jobs pass. Preview runs build their own versioned `cli-build-<version>` artifact and smoke test the published preview command.

**Publish** (Ubuntu, unless `dry_run` is set)

1. Re-runs `sync-versions.ts` because the build artifact excludes package manifests.
2. `[bun apps/cli/scripts/publish.ts --tag <latest|beta|next|v<N>.stable>](../scripts/publish.ts)` — publishes the eight platform packages in parallel via OIDC trusted publishing (`bun publish --provenance`, no `NPM_TOKEN`), then the umbrella package last so `optionalDependencies` resolve cleanly at install time.
3. `softprops/action-gh-release` creates an **empty draft** Release `v<version>` on `supabase/cli`.
4. `[upload-release-assets.ts upload](../scripts/upload-release-assets.ts)` uploads the archives, packages, `checksums.txt`, unversioned aliases, and `install` script **one asset at a time** with `gh release upload --clobber`, up to three attempts each with a five-minute timeout. `gh` itself retries 5xx responses and dropped connections three times within a second; the outer loop covers longer stalls and the `--clobber` delete, which `gh` does not retry. `uploads.github.com` fails single uploads often enough that this is routine: in September 2026 one beta release hit a multi-hour backend degradation and another lost one connection on a healthy backend. The asset list, retry policy, and timeout handling are covered by the unit and integration tests next to the script.
5. `upload-release-assets.ts verify` compares `gh release view --json assets` with the expected asset names. The job fails if any asset is missing or not `uploaded`, so a partial set is never published.
6. `gh release edit v<version> --draft=false` finalises it (immutable from this point). Maintenance releases add `--latest=false` so `releases/latest` keeps pointing at the current major.

If publishing fails, choose **Re-run failed jobs** within seven days to reuse the original artifact. Avoid **Re-run all jobs** once npm publication starts. GitHub deletes the previous artifacts before the new attempt, and rebuilding can change package bytes. If npm rejects a repeat upload because the original is still staged, `publish.ts` waits for it to become installable and checks its integrity against this run's build. Once the artifact has expired or been deleted, the options are a `workflow_dispatch` on the tag, which rebuilds bytes that differ from npm and re-pushes the Homebrew/Scoop manifests, or deleting the draft.

### Post-publish: Homebrew + Scoop

Each updater downloads `checksums.txt` from the GitHub Release for the requested version. These jobs can run after the build artifact expires.

Both updaters run automatically from `release-shared.yml`'s `publish-homebrew` and `publish-scoop` jobs after the GitHub Release is finalised. Each job mints a GitHub App token scoped to `homebrew-tap` / `scoop-bucket` (via `actions/create-github-app-token` with the `GH_APP_CLIENT_ID` + `GH_APP_PRIVATE_KEY` secrets), runs `gh auth setup-git` + sets a `github-actions[bot]` git identity, then invokes `apps/cli/scripts/update-homebrew.ts` / `update-scoop.ts` with `--name <brew_name>` / `--name <scoop_name>`:

- `stable` → `--name supabase` (the default formula / manifest, what `brew install supabase` resolves)
- `beta` → `--name supabase-beta` (a separate formula / manifest for the prerelease channel)
- `maintenance` → `--name supabase@<N>` / `--name supabase-v<N>-stable` (the Homebrew class is `SupabaseAT<N>`)
- `next` → skipped (npm and GitHub prerelease only)

### Post-publish: install-channel verification

Once the channels are live, a reusable workflow runs automatically (last in `release-shared.yml`, non-gating — by the time it runs the artifacts are already published, so a failure surfaces as a red post-release signal rather than blocking distribution):

- `[verify-install-channels.yml](../../../.github/workflows/verify-install-channels.yml)` (`verify-install-channels` job) — runs a **real** `brew install` (macOS **and** Linux, so both the `on_macos` and `on_linux` stanzas of the formula are exercised), `scoop install`, and `curl|bash` install of the **published** install script (fetched from the release asset, not the repo checkout) against the just-published Homebrew tap, Scoop bucket, and GitHub Release. Each leg then asserts `supabase --version` matches and runs `supabase --help` to exercise the actual command tree. brew, scoop, and the install script each verify the published `sha256`/`hash` against the downloaded tarball, so this is the signal that would have caught CLI v2.107.0 (where the brew/scoop manifests shipped checksums that did not match the release tarballs and every `brew install` / `scoop install` failed). It only runs for `beta`/`stable`/`maintenance` (the channels that publish brew/scoop) and can be dispatched manually against any already-published version via the Actions tab.

### Daily: setup-cli smoke test

[`setup-cli-smoke-test.yml`](../../../.github/workflows/setup-cli-smoke-test.yml) runs every day on a schedule, outside the release pipeline. It tests the newest version on each npm dist-tag whose version depends on the `@supabase/cli-*` platform packages (today `latest`, `beta`, `next`, and `v2.stable`). Older lines, such as the `hotfix` dist-tag, download the binary in a postinstall script that setup-cli v3 does not run, so they are skipped. Versions published less than three hours earlier are skipped too: right after a publish, npm can still serve an older package list, and `npm install` then skips the new platform package without an error, so a check run right after publishing reports fallbacks that are only propagation delay. Each version is installed through `supabase/setup-cli` v1 and v2 (the GitHub Release download path) and v3 (the npm package) on Linux, macOS, Windows, and Alpine, and one ubuntu job forces the v3 GitHub release fallback. Scheduled runs post to Slack, naming the affected versions, when a job fails or when v3 fell back from npm to the GitHub release. They also post when no version could be picked, or when `latest` does not depend on the platform packages, so a run never passes without testing anything. Because the check runs once a day, a `beta` or `next` version that a newer one replaces within a day is never tested, and a broken release can take up to a day to show up. To test a specific version, dispatch the workflow with `version`; manual runs do not post to Slack.

### Code signing (macOS)

The macOS binary (`supabase` Bun SFE, `darwin-arm64` and `darwin-x64`) is signed inside `build.ts` between compilation and archiving, so the signed bytes flow into every channel that consumes `packages/cli-darwin-*/bin/` — npm platform packages, Homebrew, and the GitHub Release tarballs (which also feed the `install` script and `setup-cli`). Background: [ADR 0014](../../../docs/adr/0014-macos-code-signing-and-notarization.md).

Why this exists: `bun build --compile` emits only a degenerate "linker-signed" ad-hoc signature (identifier `a.out`, no requirements blob). macOS 26+ AMFI rejects it and SIGKILLs the process at launch ([CLI-1621](https://linear.app/supabase/issue/CLI-1621) / [#5556](https://github.com/supabase/cli/issues/5556)). A full ad-hoc signature fixes it.

- **Signing runs on the Linux build runner** via [`rcodesign`](https://github.com/indygreg/apple-platform-rs) (the apple-codesign project), which signs Mach-O binaries without a macOS host. The native macOS runners also ad-hoc sign their binaries for the version check. Neither step requires Apple credentials. The version + sha256 are pinned in the "Install rcodesign" step of [`build-cli-artifacts.yml`](../../../.github/workflows/build-cli-artifacts.yml).
- **CI hard-fails if signing is unavailable**: the build job sets `SUPABASE_CLI_REQUIRE_SIGNING=1`, so a missing `rcodesign` fails the build rather than silently shipping unsigned binaries. Local builds without `rcodesign` degrade to a warning and skip signing.
- **Validation gate (required before every production cut):** signing is produced on Linux, so it must be _proven_ on a real Mac before publishing. This is automatic — `publish` has `needs: smoke-test` and the macOS smoke legs (`macos-latest`, `macos-15-intel`) both check the signature and run the binary; a bad signature fails smoke-test and blocks publish. **Before relying on a release, dispatch a staged dry run and confirm the macOS smoke legs are green:**

  ```sh
  gh workflow run release.yml --field channel=beta --field version=0.0.0-beta.99 --field dry_run=true
  # Watch the run; the macOS smoke-test legs must pass. `dry_run=true` runs build + smoke
  # (signature verification + `supabase --version`) but skips publish.
  ```

  This is the gate that catches any divergence between an `rcodesign`-produced ad-hoc signature and what macOS AMFI accepts. Do not promote a real (`dry_run=false`) release until a dry run on the same commit has shown the macOS smoke legs green.

> **Phase 2 (Developer ID + notarization)** is not yet enabled. It only matters for the _direct-download_ path (a quarantined `.tar.gz`/`.zip` from the GitHub Release), not for Homebrew/npm/Scoop. It will be added behind Apple credential secrets — see [ADR 0014](../../../docs/adr/0014-macos-code-signing-and-notarization.md).

### Verification

The `verify-install-channels` workflow above automates the manual checks below for the brew/scoop/install-script channels; the steps remain useful for a manual sanity check or for the npm/provenance bits the workflow does not cover. After `release-shared.yml` finishes (all jobs including `publish-homebrew` and `publish-scoop`):

```sh
npm view supabase@0.1.0 dist-tags   # expect: latest: 0.1.0 (beta: 0.1.0-beta.N, next: 0.1.0-next.N, or v<N>.stable for those channels)
gh release view v0.1.0 --repo supabase/cli

# macOS / Linux:
brew update && brew upgrade supabase   # or: brew install supabase-beta, supabase@<N>
supabase --version   # expect: supabase v0.1.0

# Windows:
scoop update
scoop install supabase                 # or: scoop install supabase-beta, supabase-v<N>-stable
supabase --version   # expect: supabase v0.1.0
```

The npm package page should also show **Provenance** linking back to `supabase/cli` + `release.yml` (OIDC-attested build).

### Rollback

There is no rollback. Published artifacts are immutable, and repointing npm `latest`, reverting the Homebrew and Scoop manifest commits, and editing the GitHub Release is slower and riskier than it looks: npm dist-tag behaviour has sharp edges, it needs registry and tap permissions that few maintainers hold, and users who already upgraded are not helped. Ship forward instead, through the [hotfix flow](#hotfix-release-flow): a `revert:` PR into `main` gets users to a known-good build through the same audited pipeline. The same applies to a maintenance line, with a `revert:` PR into `v<N>.x` followed by a maintenance dispatch. The decision is recorded in [ADR 0030](../../../docs/adr/0030-hotfix-releases.md).

---

## See Also

- [ADR 0011](../../../docs/adr/0011-cli-release-and-distribution-strategy.md) — the decision record. Channel choices, signing rationale, open pre-cutover gates.
- [ADR 0028](../../../docs/adr/0028-release-branches-and-maintenance-lines.md) — the `next` channel and `v<N>.x` maintenance lines.
- [ADR 0030](../../../docs/adr/0030-hotfix-releases.md) — hotfix criteria, forward-only releases, and the required `Check deploy`.
- `[apps/cli/docs/binary-distribution.md](./binary-distribution.md)` — how each platform package's `supabase` binary is built and resolved at runtime.
- `[tools/release/local-release.ts](../../../tools/release/local-release.ts)` — Ring 1 implementation.
- `[apps/cli/scripts/build.ts](../scripts/build.ts)`, `[publish.ts](../scripts/publish.ts)`, `[sync-versions.ts](../scripts/sync-versions.ts)`, `[update-homebrew.ts](../scripts/update-homebrew.ts)`, `[update-scoop.ts](../scripts/update-scoop.ts)` — release script implementations.
- `[.github/workflows/release.yml](../../../.github/workflows/release.yml)`, `[release-shared.yml](../../../.github/workflows/release-shared.yml)`, `[deploy.yml](../../../.github/workflows/deploy.yml)`, `[deploy-check.yml](../../../.github/workflows/deploy-check.yml)`, `[fast-forward.yml](../../../.github/workflows/fast-forward.yml)`, `[sync-branches.yml](../../../.github/workflows/sync-branches.yml)`, `[branch-policy.yml](../../../.github/workflows/branch-policy.yml)` — Ring 3 pipeline and branch promotion.
