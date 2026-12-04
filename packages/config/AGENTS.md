# @supabase/config

Supabase project configuration package built on Effect V4 Schema — owns the canonical
`CliConfig` schema, config file loading/saving, and JSON Schema generation.

## Entrypoints

Entries come in pairs (ADR 0035): each area has a plain entry and an Effect twin, and an entry
exists if and only if its twin does. Supported paths: `.` ↔ `./effect`, `./io` ↔ `./effect/io`,
`./convert` ↔ `./effect/convert`, plus `./internal` and two generated JSON Schema artifacts
(`./schema.json`, `./project-schema.json`). Paired operations share a name and parameter types;
plain entries return Promises or are synchronous, Effect entries return Effects, and shared symbols
(schemas, types, constants, error classes, total functions) are identical on both sides. Effect
entries never bind a platform; `./io` binds one through export conditions. A new area follows the
rules in ADR 0035 §7, and `tests/entrypoint-pairing.unit.test.ts` fails when an entry lacks its twin
or a pair's names or parameters drift.

- `@supabase/config` (`.`) — pure, browser/edge-safe surface. `CliConfigSchema`/`ProjectConfigSchema`
  and their derived types, config encoding, sparse-config defaults, the `ProjectConfig` converters
  (`toProjectConfig`, `fromConfigDocument`, `fromApiProjectConfig`, …), and error classes. No file
  IO, no Effect-returning function, no `@effect/platform-*`/`node:`/`bun:` module anywhere in its
  transitive import graph. `fromConfigDocument` also accepts a `CliConfigWithRawPresence` pair (a
  `CliConfig` alongside which keys were actually present in the source document) — presence matters
  because the schema defaults every optional section, so the decoded `CliConfig` alone can't tell
  "explicitly set to the default" from "never set" (ADR 0021). Call `unmappedApiFields` after
  `fromApiProjectConfig` if you care whether this package version understood the response. Also
  exports the config-diff classification engine — `diffProjectConfig`, `ConfigChange`/
  `ConfigChangeClass`/`ConfigChangeCounts`/`ConfigChangeSet`, `DiffProjectConfigOptions` — a pure,
  synchronous comparison between two `ProjectConfig` projections (ADR 0022), promoted here from
  `./internal` now that Studio is a second consumer.
- `@supabase/config/convert` — the `config.toml` ↔ `config.jsonc` converters as plain, synchronous,
  effect-free code: `convertCliConfigTomlToJsonc(source)` and `convertCliConfigJsoncToToml(source)`
  return the converted document or throw `CliConfigConvertError` (a plain `Error` subclass with
  `_tag`, `reason`, `detail`, `sourceLine?`), plus the `CliConfigConverted`/`CliConfigConvertedToml`
  and `MovedTomlComment`/`MovedJsoncComment` types. Its import graph reaches only
  `smol-toml` and `jsonc-parser` (pinned by `tests/entrypoint-purity.unit.test.ts`). It does not
  re-export `.`.
- `@supabase/config/io` — a Promise-based file-IO facade for **external, non-Effect Node/Bun
  consumers only**: `loadCliConfig`, `loadCliConfigFile`, `saveCliConfig`, `configJsonPath`,
  `configTomlPath`, `findCliProjectRoot`, `findCliProjectPaths`, `loadCliProjectEnvironment`,
  `loadDotEnvFile`, `inferFunctionsManifest`, plus everything from `.`. Resolved via package.json
  exports conditions (`bun`/`node`/`browser`/`default`). Has zero internal consumers by design —
  nothing inside this monorepo should import it. `configJsonPath`, `configTomlPath` and
  `loadDotEnvFile` are not on the exported `CliConfigIo` interface (widening it is breaking); they
  join it in the next major, which also aligns `inferFunctionsManifest` to `{ cwd }`.
- `@supabase/config/effect` — the Effect twin of `.`: re-exports everything from `.` and shadows
  `resolveCliConfigValue`/`resolveCliConfigSubtree` (Effect-typed) and `validateCliConfig`
  (failing with `SchemaError`; the plain function in `.` is the single implementation). Its
  file-IO exports (`CliConfigStore`/`cliConfigStoreLayer`, `loadCliConfig`, `saveCliConfig`,
  `loadCliProjectEnvironment`, `inferFunctionsManifest`, …) are `@deprecated` re-declarations,
  kept until the next major; use `./effect/io`. Never binds a platform.
- `@supabase/config/effect/io` — `./effect` plus the Effect IO programs (`loadCliConfig`,
  `loadCliConfigFile`, `saveCliConfig`, `configJsonPath`, `configTomlPath`, `findCliProjectRoot`,
  `findCliProjectPaths`, `loadCliProjectEnvironment`, `loadDotEnvFile`, `inferFunctionsManifest`)
  and `CliConfigStore`/`cliConfigStoreLayer`, none deprecated. The programs require
  `FileSystem`/`Path`; the consumer provides the layers.
- `@supabase/config/effect/convert` — the shared Effect core (the deprecated IO aliases live only in `./effect`) plus Effect-returning
  `convertCliConfigTomlToJsonc`/`convertCliConfigJsoncToToml` (a `CliConfigConvertError` refusal
  fails typed, anything else is a defect), `CliConfigConvertError` and the convert types.
- `@supabase/config/internal` (CLI-2234) — NOT covered by semver, and only `apps/cli` may import it
  (enforced by `tests/monorepo-import-contract.unit.test.ts`). Carries `apps/cli`'s own
  config-loading entrypoints and contract-guard tests: `loadCliConfig`/`resolveCliConfigValue`/
  `resolveCliConfigSubtree` — the SAME runtime functions `./effect` exports, re-typed here to
  additionally accept the internal-only `cliCompat` option (`InternalLoadCliConfigOptions` for
  `loadCliConfig`; `resolveCliConfigValue`/`resolveCliConfigSubtree`'s own widened options type,
  `InternalResolveCliConfigOptions`, is package-internal and not itself re-exported) — plus the
  otherwise-internal registry data (`AUTH_HOOK_NAMES`, `unmappedSecretApiPaths`,
  `projectConfigMappingRows`, `ProjectConfigMappingRow`, `ProjectConfigApiAttributes`,
  `ENV_CAPTURE_REGEX`, and `withoutSafeIntegerBounds` for the CLI's published lock schema), the
  JSONC parser (`parseJsonc`, `JsoncSyntaxError`) and `cliConfigFormatForPath`, `findUnknownCliConfigKeys` (schema-derived unknown-key paths of a raw document, each with the keys its parent table accepts), `decodeCliConfigWithoutTableRules` (the decode with the table rules left out) with the table rule functions (`cliConfigSmtpIssues`, `cliConfigExternalProviderIssues` with `EXTERNAL_PROVIDER_IDS` (the built-in provider ids), `cliConfigSmsProviderIssues` with `SMS_PROVIDER_REQUIRED_FIELDS`, `cliConfigServiceVersionIssues`, `cliConfigMigrationChecksIssues`, `cliConfigThirdPartyCustomIssues`), `collectCliConfigEnvReferences` and `cliConfigStandIn`, `scanCliConfigDocument` (a caller-owned scan of raw TOML/JSON/JSONC text whose `locate` finds the line/column of a key or value; `CliConfigLocation` is a position). It also carries
  `supabase config pull`/`diff`'s own support surface
  (CLI-2064): the format-preserving surgical editor (`applyConfigEdits` and its
  `ConfigEdit`/`ConfigEditOutcome`/`ConfigEditRefusal`/`ConfigEditRefusalReason`/`ConfigEditValue`/
  `AppliedConfigEdit` types — the config diff engine itself, `diffProjectConfig` and its
  `ConfigChange`/`ConfigChangeClass`/`ConfigChangeCounts`/`ConfigChangeSet`/
  `DiffProjectConfigOptions` types, lives on `.`, not here — see above),
  `updateJsonDocument` (comment-preserving JSON/JSONC rewrite), `dualScopeProjectConfigPaths`, the raw `[remotes.*]` helpers `remoteNameForProjectRef`/
  `remoteProjectIdEntries`, the atomic single-file writers `writeCliConfigDocumentText` (replace) and
  `createCliConfigDocumentText` (create, never replacing)/`CliConfigWriteError`, and the two pipeline stages `loadCliConfig` is built from —
  `parseCliConfigDocumentFile` (discover and parse) with `mergeParsedCliConfig` (merge the
  `[remotes.*]` block a caller-supplied `selectRemote` picks) and `decodeMergedCliConfig` (interpolate `env()` against a caller-supplied
  env record, then decode and validate, optionally on an overlaid document) — kept off `./effect`'s public surface deliberately (no consumer outside
  `apps/cli` needs them, and internal-only keeps the published semver surface unchanged). Anything
  here can change or vanish in any release.
  Migration-check vocabulary for the CLI resolver: `MIGRATION_CHECK_RULES`, `mapMigrationCheckRules`,
  `DEFAULT_MIGRATION_CHECK_SEVERITY`, `MigrationCheckRule`, and `MigrationCheckSeverity`.
- `@supabase/config/schema.json` — generated JSON Schema (draft-07) for `CliConfig` (a
  `dist/` build output); number, integer, boolean, enum and string-list fields also accept `env(VAR)` strings.
- `@supabase/config/project-schema.json` (CLI-2234) — generated JSON Schema (draft-07) for
  `ProjectConfig`, derived from `ProjectConfigSchema` (`src/core/lib/project-config/project-schema.ts`); a
  `dist/` build output alongside `schema.json`.

## Source layout

`src/` holds only area folders (`core/`, `io/`, `convert/`, `internal/`, `shared/`). An area folder
keeps just its entry files at its root and all implementation in its `lib/`; code used by more than
one area, such as everything `./convert` shares with `.`, lives in `shared/` and never imports from an
area. The package-wide guard tests live in `tests/`.

## Monorepo import rule

- A file anywhere in this monorepo that needs **any** Effect-native symbol (the `CliConfigStore`
  service, `loadCliConfig`/`saveCliConfig`, project-environment resolution, functions-manifest
  inference, etc.) imports everything it needs from the matching `@supabase/config/effect*` entry (`./effect/io` for
  IO, `./effect/convert` for converters) — never mix that with importing the same package's
  default entrypoint in the same file, and do not use the deprecated IO exports of `./effect`.
- A file that needs only pure symbols (the schema, types, encoding, sparse defaults, errors) imports
  from `@supabase/config`.
- `@supabase/config/io` is exclusively for external consumers outside this monorepo that aren't
  Effect-native. Do not add an internal consumer of it.
- `@supabase/config/internal` is for `apps/cli`'s own config-loading entrypoints and contract-guard
  tests only — a symbol that needs the internal-only `cliCompat` typings, or the internal
  registry data, imports it from there; every other symbol in the same import statement stays on
  its public specifier (`.`/`./effect`). Enforced: every `@supabase/config/internal` occurrence
  outside this package must be under `apps/cli/`.
- Never deep-import this package's internals (e.g. `@supabase/config/src/io/lib/io.ts`). Only the entrypoints above are supported import paths.

## Pure-graph invariant

`src/core/index.ts`'s transitive runtime import graph must never grow to include `io/lib/io.ts`,
`io/lib/paths.ts`, `io/lib/project.ts`, `io/lib/functions-manifest.ts`, `io/bun.ts`, `io/node.ts`,
`io/lib/promise-facade.ts`, `core/effect.ts`, `io/effect.ts`, `convert/effect.ts`,
`io/lib/cli-config.layer.ts`, or `io/lib/cli-config.service.ts` — that would drag file-IO/Effect-platform
machinery into a graph bundlers (e.g. Studio) need to tree-shake as browser-safe.
`tests/entrypoint-purity.unit.test.ts` enforces this by statically walking `core/index.ts`'s real relative
import graph against a hardcoded allowlist, pins the Effect entries' graphs (driven by the exports map) and every entry's exact runtime export surface, and
asserts the package.json `exports` map shape. Any change that grows the pure graph or the export
surface must update that test deliberately — it is not meant to be a silent pass.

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
surface is instead enforced per-PR by export snapshots and purity walkers (see "Testing" below)
plus the repo-root `pnpm check:config-api` (`tools/config-api-compare.ts`), which diffs this
package's declaration output between the PR base and head commits and is advisory at PR time. The
hard gate is a release-time tarball diff — `tools/config-release-gate.ts`, run by the `plan` job in
`.github/workflows/release-config.yml` — see "Releases" below.

### Publishing the tarball (CLI-2234)

A `.npmignore` file exists at this package's root — even though its own rules exclude almost
nothing `files` in package.json doesn't already exclude — because npm's packlist walk otherwise
falls back to the ROOT `.gitignore` for this whole directory, and that file's bare `dist` line
prunes `packages/config/dist/` from the walk entirely before `files` is ever consulted, silently
shipping a tarball with zero `dist/**` files. An `.npmignore`'s mere presence (regardless of
content) stops npm from consulting `.gitignore` at all; `files` still governs what actually ships.
Verify `npm pack --dry-run` and `pnpm pack --dry-run` produce equivalent content after touching
either file.

## Testing

Run tests from this package with `bun --bun vitest run --project unit` (plain `node` vitest is
broken here). Always run the relevant unit tests for what you changed before considering a task
done. Besides ordinary behavioral coverage, the following contract tests enforce this package's
own guarantees and must stay green after any entrypoint or type-surface change:

- `tests/entrypoint-purity.unit.test.ts` — the pure-graph invariant above (also walked separately for
  `src/io/browser.ts`, the `browser` condition target for `./io`), plus pinned export-name
  snapshots for `.`/`./effect`/`./internal` and the package.json `exports` map shape.
- `tests/monorepo-import-contract.unit.test.ts` — the "Monorepo import rule" above: no internal
  `./io` consumer, no deep `@supabase/config/src/*` import, and no `@supabase/config/internal`
  import outside `apps/cli/` — scanning `apps/` and `packages/` while excluding this package's own
  directory.
- `src/core/lib/resolve/resolve.unit.test.ts` — behavioral coverage of the public sync resolvers.
- `scripts/json-schema-postprocess.unit.test.ts` / `scripts/build-artifacts.unit.test.ts` — the
  `$id`/`title`/`description` metadata `withSchemaMetadata` adds, and, against the real generated
  documents, that every config number schema is finite (no non-finite `anyOf` split reaches the
  published artifacts).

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
