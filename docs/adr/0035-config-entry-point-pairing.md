# 0035. Config Entry-Point Pairing

**Status**: accepted
**Date**: 2026-11-27

## Problem Statement

`@supabase/config` serves two kinds of consumer: Effect-native code (the CLI) and plain
TypeScript code (Studio, the docs site, third-party tools). [ADR 0009](0009-configuration-schema-and-validation.md)'s
2026-08-24 decision gave it three module entry points, and a fourth (`./convert`) has since been
added:

| Entry       | Flavour        | Holds                                                                                                |
| ----------- | -------------- | ---------------------------------------------------------------------------------------------------- |
| `.`         | plain, sync    | schemas, types, encoding, sparse defaults, `ProjectConfig` converters, diff, errors                  |
| `./convert` | plain, sync    | `config.toml` ↔ `config.jsonc` converters; never loads `effect`                                      |
| `./io`      | plain, Promise | file IO (load, save, find project, env, functions manifest)                                          |
| `./effect`  | Effect         | everything in `.`, plus the Effect versions of `./io`, the config store, path helpers and validation |

Three problems follow from that shape:

- **`./effect` is a catch-all.** It is the Effect counterpart of `.` and of `./io` at once, and any
  Effect-returning export lands there by default. Its graph reaches the file-IO modules (and
  `node:crypto`) even for a consumer that only wants schema validation.
- **Pairing is accidental.** `./io` mirrors part of `./effect`'s IO surface by name, but nothing
  requires it. The mirror has gaps (`configJsonPath`, `configTomlPath` and `loadDotEnvFile` have no
  Promise counterpart) and drifts in arguments (`inferFunctionsManifest` takes `{ cwd }` on one side
  and `cwd` on the other). `./convert`'s Effect wrapper lives in `./internal`, out of reach of Effect
  consumers outside the CLI.
- **There is no rule for the next entry.** Each new entry re-decides which flavour it is, whether it
  re-exports `.`, and where its counterpart goes.

## Decision

### 1. Entries come in pairs

Every public module entry belongs to an **area** and a **flavour**. Each area has exactly two
entries:

| Area     | Plain      | Effect            |
| -------- | ---------- | ----------------- |
| core     | `.`        | `./effect`        |
| `<area>` | `./<area>` | `./effect/<area>` |

An entry exists if and only if its twin exists. Area names are single kebab-case path segments;
`effect` and `internal` are reserved. `./internal` (not covered by semver) and the generated
`*.json` schema artifacts are outside this rule.

`./effect` is the Effect twin of `.` and nothing else. An Effect export that belongs to an area goes
to that area's `./effect/<area>`, never to `./effect`.

The source tree mirrors the pairs the same way: `src/core/`, `src/io/` and `src/convert/` each hold
their plain and Effect entry files at the folder root and their implementation in `lib/`.

### 2. What a flavour means

An operation **can fail** when it throws, rejects or fails with an error class this package exports
or documents for it, including Effect's `SchemaError` and `PlatformError`. Any other throw is a
defect. An operation that cannot fail and performs no IO
is **total**.

- **Plain** entries never return an Effect. An operation that performs IO, or otherwise needs a
  runtime, returns a Promise; every other operation is synchronous. Failures throw or reject.
- **Effect** entries return an Effect from every operation that can fail, performs IO, or needs a
  service. Failures go in the error channel, defects are defects, and requirements go in the
  requirements channel.
- **Shared symbols** are identical on both sides: schemas, types, constants, error classes and total
  functions. The Effect twin re-exports them; it never wraps a total function in an Effect.

Under this definition `encodeCliConfigToJson`/`encodeCliConfigToToml` are total (their only throw is
an encode defect on a value that already type-checks as `CliConfig`), as are
`resolveCliConfigValue`/`resolveCliConfigSubtree`. The `ProjectConfig` converters
(`toProjectConfig`, `fromConfigDocument`, `fromApiProjectConfig`, `attachApiResponse`) and
`unmappedApiFields` can fail with `ProjectConfigParseError`, and `validateCliConfig` can fail with
`SchemaError`.

### 3. Operations are paired by name and parameters

A plain operation and its Effect counterpart have the same export name and the same parameter
types; the import path selects the flavour. A plain adapter may fill a default that the Effect side
takes from its environment (for example `process.env` for `baseEnv`), but takes the same arguments.

The only unpaired exports allowed are flavour-specific constructs: service keys and Layers exist
only on the Effect side, and types that describe a plain adapter itself (such as `CliConfigIo`)
exist only on the plain side.

### 4. One implementation per operation

An operation's logic lives once. Either:

- the Effect program is the implementation, and the plain operation is an adapter that runs it on a
  runtime; or
- a synchronous plain function is the implementation, and the Effect operation lifts it: a throw of
  the operation's documented error class becomes a typed failure, anything else a defect (as
  `./effect/convert` does).

Neither side adds behaviour of its own. Both sides surface the same error instance, so `instanceof`
on the plain side and `catchTag` on the Effect side see the same class; error classes shared with
an entry that never loads `effect` are plain `Error` subclasses that carry `_tag`.

### 5. Re-exports follow the flavour, never another area

- An Effect area entry re-exports `./effect`'s core surface (`.` plus the Effect forms of its
  operations, not the IO exports deprecated in step 2), so one import carries the core vocabulary.
- A plain area entry re-exports `.` only when that adds no package dependency the area does not
  already have. `./io` re-exports `.`; `./convert` does not, because `.` would bring `effect` into a
  graph that reaches only `smol-toml` and `jsonc-parser`.
- No entry re-exports another area or the other flavour's root. Star re-exports that bind one name
  to different values are ambiguous: TypeScript rejects them (TS2308), and the name silently
  disappears from the module namespace.

### 6. Platform binding stays on the plain side

Effect entries never bind a platform: operations declare `FileSystem`, `Path` or other services as
requirements, and the consumer provides the Layers. Plain entries that perform IO bind the platform
through package.json export conditions (`bun`, `node`, a `browser` stub that rejects when called,
and `default`). Each plain IO area builds its own lazily built, process-lifetime runtime over that
platform layer, so one area's service failing to build does not affect another. Plain entries
without IO, and all Effect entries, carry no runtime conditions beyond the `bun` source mapping.

### 7. When to add an area

An area is added when a set of operations either:

- needs a different dependency footprint or runtime from the entries that would otherwise hold them
  (`./io` needs a platform; `./convert` avoids `effect`), or
- forms a self-contained capability that consumers use on its own and that would otherwise widen
  core.

Grouping for its own sake is not a reason. Validation is a single function today, so
`validateCliConfig` stays in core; if it grows into a capability of its own it becomes `./validate`
and `./effect/validate`. The plain side's needs decide admission; the Effect twin follows from §1.

### 8. Enforcement

- A pairing test reads the entry list from package.json `exports`, including every condition target
  (`io/bun.ts`, `io/node.ts`, `io/browser.ts`), and loads each entry's real module namespace. It fails when
  an entry lacks its twin, when a plain operation has no same-named Effect export, or when an Effect
  export outside its flavour root has no plain counterpart and is not a service key or Layer.
- Type-level assertions check that each pair's parameter types match. Types-only exports, which a
  module namespace cannot see, are covered by the release type-surface gate.
- The entry-point purity walker pins each entry's import graph, driven by the same `exports` list.
- The monorepo import contract parses import specifiers (not substrings), allows a file to import
  from one flavour of this package only (`./internal` aside), and keeps plain IO entries free of
  internal consumers.

## Migration

Steps 1 and 2 are minor releases and may ship together. Step 3 is a major release.

1. **Add the missing twins and the guards.**
   - `./effect/io`: the Effect IO programs (`loadCliConfig`, `loadCliConfigFile`, `saveCliConfig`,
     `configJsonPath`, `configTomlPath`, `findCliProjectRoot`, `findCliProjectPaths`,
     `loadCliProjectEnvironment`, `loadDotEnvFile`, `inferFunctionsManifest`), `CliConfigStore` and
     `cliConfigStoreLayer`.
   - `./effect/convert`: the Effect converters, moved out of `./internal`.
   - Plain gaps, all additive: `./io` gains `configJsonPath`, `configTomlPath` and `loadDotEnvFile`,
     and the optional `options` argument on `findCliProjectRoot`, `findCliProjectPaths` and
     `loadCliConfigFile`; `.` gains a synchronous `validateCliConfig`. The new `./io` functions stay
     off the exported `CliConfigIo` interface, since widening an interface consumers may implement
     is breaking; they join it in step 3.
   - Types: `.` gains the `FindCliProjectPathsOptions` type, and `CliConfigStore.loadFile` gains the
     same optional `options` as `loadCliConfigFile`.
   - The pairing test, type-level parameter checks and specifier-parsing import contract. CLI files
     that import from both `.` and `./effect` today move to a single flavour.
2. **Deprecate the catch-all.** Mark the IO exports on `./effect` `@deprecated` in favour of
   `./effect/io`. Move the CLI's imports to `./effect/io` and `./effect/convert`, and drop the convert
   wrapper from `./internal`.
3. **Remove** (major).
   - Remove the IO exports from `./effect`, and add the purity check that `./effect`'s graph does not
     reach the file-IO modules.
   - Make `./effect`'s `ProjectConfig` converters and `unmappedApiFields` Effect-returning, failing
     with `ProjectConfigParseError`.
   - Remove the Effect shadows of `resolveCliConfigValue`/`resolveCliConfigSubtree`, so `./effect`
     shares the total functions from `.`. `./internal` keeps its own synchronous variants that accept
     the `cliCompat` option.
   - Change `./io`'s `inferFunctionsManifest` to take `{ cwd }`, matching the Effect side, and add
     step 1's new `./io` functions to `CliConfigIo`.

### Shipping the major

Step 3 is a `feat(config)!:` PR into `next`, like any breaking change in this repository. It reaches
`develop` when `next` is fast-forwarded at the next CLI major cut, and `@supabase/config`'s own
release train, which runs only from `develop`, then computes `2.0.0` and publishes it through the
usual approval.

The config release train's commit analyzer currently uses the default Angular preset, which reads
only a `BREAKING CHANGE:` footer as breaking and does not parse a `!` header at all. Before step 3,
the analyzer switches to the `conventionalcommits` preset, so the `!` title that the PR title lint
already requires for breaking changes is the single signal, with no footer to forget. The switch
adds `conventional-changelog-conventionalcommits` as a devDependency of `packages/config` and sets
the preset for both the commit analyzer and the release-notes generator, so the release notes carry
the breaking change too.

## Rationale

- **Pairs over a catch-all.** A fixed twin per area gives every new entry a known Effect location,
  so `./effect` cannot grow beyond core.
- **Path selects flavour.** Same-named, same-parameter operations keep the README's existing
  `./io` ↔ `./effect` name mirroring and make switching flavour a one-line import change.
- **One implementation.** Adapters in one direction or the other stop the flavours drifting in
  behaviour or error shape.
- **A precise "can fail".** Tying failure to documented error classes bounds which operations need
  Effect twins and keeps total functions shared.
- **`effect/` as a prefix.** Effect consumers see one subtree, and lint rules can match
  `@supabase/config/effect*`.
- **Majors ride the CLI's `next`.** No branch or title-lint exception is needed, and breaking
  changes to the package follow the same review path as the CLI's.

## Consequences

### Positive

- Every area is reachable from plain and Effect code, with the same names and parameters.
- `./effect` becomes the Effect twin of core, with no file IO in its graph.
- Effect consumers outside the CLI get the IO programs and convert wrapper from public,
  semver-covered entries instead of `./internal`.
- Adding an area is mechanical, and the pairing test catches an unpaired or mismatched export.

### Negative

- More entries in the export map, each with build output, purity coverage and docs.
- Some twins are thin: Promise adapters for path helpers, an Effect lift for two converters.
- `@supabase/config` 2.0 waits for the next CLI major cut.
- Plain areas that skip re-exporting `.` need a second import for core types.

## Alternatives Considered

1. **`.` is the Promise entry, `./effect` the Effect entry.** `.` would carry file IO and need
   runtime export conditions, so edge runtimes that resolve neither `node` nor `browser` would fall
   through to `default` and load `@effect/platform-node`. Most of `.` is synchronous, and `./effect`
   would remain a catch-all.
2. **Keep the current layout.** `./effect` keeps absorbing every Effect export, and pairing stays
   accidental.
3. **Deprecate the IO exports on `./effect` but never remove them.** Avoids a major, but `./effect`
   never sheds file IO, the `ProjectConfig` converters stay throwing in Effect code, and the
   deprecations become permanent noise.
4. **Flavour in the name** (`loadCliConfigPromise` / `loadCliConfigEffect`) on shared entries.
   Doubles the vocabulary and loses the per-entry dependency boundaries that keep platform peers
   optional.
5. **`./promise/<area>` beside `./effect/<area>`, with no bare entries.** Symmetric, but breaks every
   plain consumer of `.` and `./io` for no behavioural gain.
6. **Suffix twins (`./<area>/effect`).** Scatters the Effect surface across the export map and
   cannot be matched by one prefix.
7. **Effect twins re-export their plain twin.** Mixes flavours, and the shared names would collide
   with the Effect versions as ambiguous star exports.
8. **A config-only exception allowing `!` titles on `develop`.** Ships majors independently of the
   CLI, but adds a path-scoped carve-out to the PR title lint and lets a breaking change skip
   `next`.

## Related Decisions

- ADR 0009: Configuration Schema & Validation (this ADR replaces its 2026-08-24 entry-point layout;
  the rest of that decision stands)
- ADR 0020: Config Naming Vocabulary (export names are unchanged by this ADR)
- ADR 0027: CLI Tracing Conventions (spans live on the Effect side, on the program when it is the implementation and on the lift when a sync function is; Promise adapters add none)
- ADR 0028: Release Branches and Maintenance Lines (`next` and the major cut)

## See Also

- [`packages/config/README.md`](../../packages/config/README.md): entry points and semver contract
- [Build and release runbook](../../packages/config/docs/build-and-release.md): build pipeline and
  release train
