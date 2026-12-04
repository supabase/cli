# @supabase/config

Owns the canonical `CliConfig` schema, config file loading and saving, and JSON Schema generation.
The guard tests in `tests/` pin the entrypoint pairing, export surfaces, import graphs, and
monorepo import rules; a failing guard's message is the rule. Update a snapshot or allowlist only
for an intended surface change.

## Entrypoints

Entries come in pairs ([ADR 0035](../../docs/adr/0035-config-entry-point-pairing.md)): a plain
entry and an Effect twin with the same names and parameter types. Choose the import by need:

- Pure symbols (schema, types, encoding, defaults, errors): `@supabase/config`. It stays
  browser-safe: no file IO, no Effect-returning function, no platform module in its import graph.
- Any Effect-native symbol: the matching `@supabase/config/effect*` entry (`./effect/io` for IO,
  `./effect/convert` for converters). Do not mix it with the default entry in one file, and do not
  use the deprecated IO exports of `./effect`.
- `@supabase/config/io` is for external non-Effect consumers; nothing in this monorepo imports it.
- `@supabase/config/internal` is outside semver and only `apps/cli` imports it.

Widening an exported interface is breaking; a symbol that cannot join one yet waits for the next
major.

## Source layout

`src/` holds only area folders. An area keeps its entry files at its root and implementation in
`lib/`; code used by more than one area lives in `shared/` and never imports from an area.

## Testing and releases

Run tests from this package with `bun --bun vitest run --project unit`; plain `node` vitest is
broken here.

This package has its own release train, independent of the CLI's: path-filtered conventional
commits, `config-v<version>` tags, stable-only from `develop`. The committed `version` is a
placeholder; never hand-bump it or hand-push a `config-v*` tag. Follow the
[build and release runbook](docs/build-and-release.md) for the pipeline, the type-surface gate,
and recovery.
