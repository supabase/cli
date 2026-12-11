# Build and release

Maintainer runbook for building and releasing `@supabase/config`.

## Build (CLI-2232)

`pnpm --filter @supabase/config build` (or `pnpm run build` from this package) runs
`scripts/build.ts`, in order:

1. Removes any stale `dist/` (a rename that leaves an orphaned compiled module behind must not
   ship), then compiles `src/` to `dist/` (`tsrs -p tsconfig.build.json`) — the `.js`/`.d.ts` output
   every `dist`/`types`/`default` export condition points at.
2. Renders both generated JSON Schema artifacts (`dist/schema.json`, `dist/project-schema.json`)
   from `toCliConfigJsonSchema()`/`toProjectConfigJsonSchema()`, post-processed (via
   `scripts/json-schema-postprocess.ts`) to add `$id`/`title`/`description`, then formatted
   through `oxfmt`.
3. Verifies every `types`/non-`bun` `default` target (plus both JSON artifacts) declared in
   package.json's `exports` map actually exists on disk.
4. Runs a tree-shake probe: bundles a probe importing only `CliConfigSchema` from the compiled
   `dist/core/index.js` for a `browser` target and asserts the output excludes registry-only code,
   proving the package.json `sideEffects: false` claim against real compiled output rather than
   merely asserting it — plus a positive-control probe (bundling `projectConfigMappingRows` from
   `dist/internal/index.js`) proving the registry-only marker is actually detectable by this bundling
   method before trusting its absence elsewhere as meaningful.
5. Runs a pack-and-install smoke test: `npm pack`s the real publish tarball (governed by `files`/
   `.npmignore` — the exact thing `npm publish` would ship), extracts it into a fresh, isolated
   consumer project, symlinks in the real, already pnpm-resolved runtime deps (network-free), and
   imports every entrypoint and JSON artifact through a real `node` process — catching `files`/
   `exports` drift a workspace-link smoke test or a `tsrs`-only build would miss entirely.

`dist/` is gitignored and rebuilt on demand — no build output is checked in. The public type
surface is instead enforced per-PR by export snapshots and purity walkers (the `tests/` guard suites)
plus the repo-root `pnpm check:config-api` (`tools/config-api-compare.ts`), which diffs this
package's declaration output between the PR base and head commits and is advisory at PR time. The
hard gate is a release-time tarball diff — `tools/config-release-gate.ts`, run by the `plan` job in
`.github/workflows/release-config.yml`; see "Releases" below.

### Publishing the tarball (CLI-2234)

A `.npmignore` file exists at this package's root — even though its own rules exclude almost
nothing `files` in package.json doesn't already exclude — because npm's packlist walk otherwise
falls back to the ROOT `.gitignore` for this whole directory, and that file's bare `dist` line
prunes `packages/config/dist/` from the walk entirely before `files` is ever consulted, silently
shipping a tarball with zero `dist/**` files. An `.npmignore`'s mere presence (regardless of
content) stops npm from consulting `.gitignore` at all; `files` still governs what actually ships.
Verify `npm pack --dry-run` and `pnpm pack --dry-run` produce equivalent content after touching
either file.

## Releases (CLI-2233)

This package has its own release train, independent of the CLI's — a `fix:`/`feat:` commit
elsewhere in the monorepo never releases `@supabase/config`, and vice versa.

- **Path-filtered conventional commits.** `semantic-release` computes the next version from commits
  scoped to `packages/config/` via `scripts/semantic-release-path-filter.ts`.
- **Tag format:** `config-v<version>` — never collides with the CLI's `v<version>` tags.
- **Stable-only, from `develop`.** No beta/alpha channel; every release publishes to npm under the
  `latest` dist-tag.
- **Workflow:** `.github/workflows/release-config.yml` — a `plan` job computes the version, packs
  the release tarball, and runs the type-surface gate against the declarations inside that tarball;
  a human approves the `config-release` GitHub environment (reviewing the plan job's step summary:
  release notes + type-surface diff); then an OIDC/provenance publish job publishes **that exact
  tarball** (`npm publish <tgz> --ignore-scripts` — no rebuild, no repack, no lifecycle scripts:
  the approved bytes are the published bytes). After publishing, the job pushes the `config-v*`
  tag, then verifies the version is registry-visible with the reviewed tarball's integrity and the
  expected dist-tag.
- **When to approve: as soon as the run is waiting.** Unlike the weekly CLI stable release, a
  config release is not batched. The hosted JSON schema is updated almost immediately when the
  platform changes, so `@supabase/config` must follow it closely. Approve once the step summary's
  release notes and type-surface diff match the merged config changes; reject if the diff shows a
  removed or renamed export the release notes do not call out as breaking.
- **`package.json`'s committed `version` (`0.1.0`) is a placeholder.** The real version is stamped
  into the tarball at pack time (`npm pkg set version` in the plan job) from the computed version —
  never hand-bump the committed field. Hand-pushing a `config-v*` tag is reserved for the
  documented recovery below.
- **Local dry runs:** `scripts/release-plan.ts` runs the plan locally without publishing;
  `tools/config-release-gate.ts --tarball` rehearses the type-surface gate locally.

### Recovering a published-but-untagged release

- **Symptom:** npm holds a version whose `config-v*` tag never reached origin, because a step
  after `npm publish` failed.
- **Why it must be fixed:** the planner derives the next version from the last `config-v*` tag,
  never from npm, so every later run re-plans the same version. As soon as any commit changes
  `packages/config`, the repacked bytes diverge from the published ones and the publish job's
  integrity guard refuses permanently.
- **Recovery option 1 (preferred, while available):** re-run the failed publish job from the
  original run, so it reuses the reviewed artifact rather than rebuilding. Two limits close this
  option: release artifacts are kept 7 days, and re-running a workflow run discards the earlier
  attempt's artifacts.
- **Recovery option 2:** create the tag directly at the commit the published bytes were built
  from. A full workflow re-run is not a substitute: semantic-release refuses to plan from any
  commit behind the release branch's tip, so a re-run pinned to the original commit reports no
  release and never reaches the publish job. `config-v*` tags are protected by a repo ruleset
  whose only bypass actor is the releaser GitHub App, so this needs a repo admin to temporarily
  grant themselves bypass on that ruleset, push the annotated tag, then restore the ruleset and
  confirm it matches its prior state. Add the matching GitHub release with `--latest=false`, since
  a config release must never become the repo's `latest` release.

### Standing release configuration (set up under CLI-2169)

The one-time go-live setup is complete. These are the standing invariants — verify them if a
release fails unexpectedly, and restore them if repo or npm settings are ever rebuilt:

1. **The `config-release` GitHub environment has required reviewers.** An environment referenced
   by a workflow is auto-created WITHOUT protection rules — the plan job asserts the rule exists
   and refuses to plan a real release without it, so a stripped environment fails closed rather
   than publishing unreviewed.
2. **npm trusted publishing is configured** for the package (repo `supabase/cli`, workflow
   `release-config.yml`, environment `config-release`); no `NPM_TOKEN` exists anywhere. Trusted
   publishing can only be configured on a package that already exists, so the package was seeded
   with a manually published `0.0.0` placeholder (no `dist/`), and the bootstrap token was
   revoked immediately after.
3. **The baseline tag `config-v0.0.0` matches that placeholder** — the tag oracle and the registry
   must always agree on the last released version. With no baseline tag, semantic-release would
   cut `1.0.0` with release notes generated from the entire monorepo history — a whole-history
   changelog as both the approval artifact and the public GH release body — so
   `scripts/release-plan.ts` refuses to plan in that state (escape hatch:
   `CONFIG_RELEASE_ALLOW_NO_BASELINE=1`). Seeding it was a hand-pushed tag, same as the
   recovery procedure above.
4. **The "Protect `config-v*` release tags" ruleset** restricts creating, moving, and deleting
   `config-v*` tags to the `supabase-cli-releaser` App (the same App the release workflows mint
   tokens from). The last `config-v*` tag is the version oracle: a stray hand-pushed tag
   permanently skews versioning, and a deleted tag wedges the next plan on an already-published
   version.
5. **The `SLACK_RELEASE_WEBHOOK` repo secret** (shared with the CLI release train — the
   cli-deployer-notifier Slack app) backs the release notifications: approval-needed ping, success,
   and failure/declined. If it's missing or rotated, the notify jobs fail and the run shows red, but
   the release itself still completes since nothing depends on the notify jobs.
