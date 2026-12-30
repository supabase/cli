# CLI Code Structure

The CLI is organized into lowercase top-level slices under `src/`:

```text
src/
  cli/
  commands/
  docs/
  auth/
  config/
  output/
  runtime/
  telemetry/
```

## Why This Structure

- `commands/` is the user-facing entry point. Each command owns its own parsing, handler, and tests.
- `auth/`, `config/`, `output/`, `runtime/`, and `telemetry/` are reusable concern slices shared by multiple commands or flags.
- `docs/` owns shared command documentation content and renderers used by both the runtime CLI and the docs generation script.
- `command-internal/` holds what commands attach to themselves or share with each other, such as the annotations `withDeprecated`, `withTargetPolicy`, `withImpact`, `withSidebar`, and `withSearchHints`. Commands depend on it, and readers such as `docs/` and `command-search/` import from it.
- `command-search/` reads the finished command tree for search, which `supabase help search` runs:
  - `surface/` holds the extractor, `surface.extract.ts`, which walks the tree the way `docs/` does and builds the shard data that `scripts/generate-search-surface.ts` writes to `contract/surface/`, and the schema the shards decode with. The hint lint and tests read those shards.
  - `engine/` is the ranking engine: pure TypeScript with no Effect, no I/O and no spans.
  - `eval/` holds the eval query sets, the ranking check and `expected-ranking.json`, which pins how the engine ranks them.
  - `command-search.service.ts` and `command-search.layer.ts` are the `CommandSearch` service and its layer, and `make-command-search.ts` builds the service from decoded shards.
- Shared concern slices still split contracts from implementations:
  - `*.service.ts` defines Effect services and public interfaces
  - `*.layer.ts` defines live implementations and wiring

This split keeps the service contract readable on its own and prevents large implementation files from turning the service definition into a mixed abstraction + wiring file. The flatter layout is preferred because it maximizes colocation and avoids adding extra folders when the file suffix already communicates the role clearly.

## Command execution

For managed commands, the executor runs `hooks.onResultReady` and writes the machine result only after required cleanup succeeds. Messages written inside the handler can appear before cleanup.

| Interface                | Responsibility                                                                                                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withManagedHandler`     | Connect parsed inputs to the handler and declare the result schema in `output`.                                                                                                                                                              |
| `handler`                | Run the command's operation. Return `{ output: data }` for the executor to deliver. Only `output` is encoded.                                                                                                                                |
| `CommandUX`              | Show tasks, request hosted mutation consent, and write human-facing messages. Its stdout helpers emit text only in text mode.                                                                                                                |
| `hooks.onFlagsParsed`    | Check parsed input before required services are built. Return `Effect.fail(error)` to skip project resolution and the handler and use normal failure delivery.                                                                               |
| `result.exit`            | After delivery, `ManagedExit.report(1)` signals failure and `ManagedExit.report(2)` signals drift. Use `ManagedExit.failure(error)` to raise a typed error in text mode or set status 1 without another machine record.                      |
| `hooks.onResultReady`    | Present a managed result after required cleanup succeeds and before machine output is written. Use this for final text, not for encoding the result.                                                                                         |
| `hooks.onV3ResultEncode` | v3 compatibility only. Return the exact stdout a shipped command wrote where standard delivery would change the bytes, or `undefined` for standard delivery. The executor does the write. Removed in v4; new commands use standard delivery. |
| `CommandExecutor.run`    | Coordinate project resolution, handler execution, cleanup, and telemetry. For managed commands, encode and deliver the machine result and report failures.                                                                                   |

Choose the handler by who writes the final result:

- Use `withManagedHandler` for a finite result. Declare `output: ResultSchema` and return `{ output: data }` from the handler, where `data` matches `ResultSchema`. The executor writes the machine result. See [`branches delete`](../src/commands/branches/delete/delete.command.ts).
- To keep shipped v3 bytes under `withManagedHandler`, return them from `hooks.onV3ResultEncode`. See [`projects list`](../src/commands/projects/list/list.command.ts).
- If the primary result is a byte stream, keep the existing handler. The executor does not deliver streams. Reading a stream internally does not prevent a command from returning a finite result.

Register managed commands with `Command.make`. Every executor-owned declaration requires the same
`config` the parser uses, including declarations passed directly to `executor.run`. Telemetry uses
this config for aliases and choice disclosure. For handlers that call `withCommandTelemetry` directly, use `aliasConfig` when the
parser declarations are needed for alias recognition but not value disclosure. Include any shared
flags accepted by the command in that config.

`withManagedHandler` accepts an optional `resolveProject`.
It receives the parsed flags and runs before the handler, with access to the required runtime
services. Return a `string` for a required ref, `Option<string>` for an optional ref, or an object
with `projectRef` when the handler also needs prepared inputs. The handler receives the same flags
and the resolver's result as its second argument. Without a resolver, it receives only the flags.

The executor attempts one telemetry flush when a managed run exits, including setup failure or
interruption. The executor caches a resolved ref before flushing. If resolution fails, it skips the handler and the cache write.

For handlers that select a database target, choose from [the target resolvers](../src/command-internal/target/resolve-target.ts):

- Use `resolveTarget` when the command needs no cache write or the operation manages its own cache. For example, `runMigrationFetch` attempts to cache the linked ref even when the user declines an overwrite.
- Use `resolveTargetAndRegisterLinkedProject` when resolving a linked target warrants a cache attempt even if the handler later fails, as in `migration repair`. The executor owns the write. Local targets, database URLs, and failed resolutions register nothing.

For an in-handler registration, the executor caches the ref after delivering a successful
result, or before reporting a failure that occurred before delivery. This keeps cache diagnostics
in their original order without moving the final writer back into the handler. The executor
attempts the cache at most once, including on interruption, and flushes telemetry at completion.
This does not change the ordering for commands that use `resolveProject`.

For final text that should appear only after required cleanup succeeds, use `hooks.onResultReady`
with `ux.writeStdoutLine`, as in [`migration new`](../src/commands/migration/new/new.command.ts).
The executor runs the hook before writing the machine result. Both `ux.writeStdout` (exact text)
and `ux.writeStdoutLine` (appends one newline) accept a string or a `() => string`. Pass literals
and already-computed result fields directly; put text-only formatting, styling, and serialization
in a callback so they run only when the write effect runs in text mode. If a handler prepares
`hookData` for a text-only write, return the data or a renderer rather than a preformatted string.
Keep I/O and other side effects outside these callbacks: JSON and stream-JSON skip them entirely.
This does not change stderr. Legacy handlers own their writes and do not use this hook.

## Dependency Direction

- `cli/` may import from `commands/`, `docs/`, and concern slices.
- `commands/` may import from concern slices.
- `auth/`, `config/`, `output/`, `runtime/`, and `telemetry/` must not import from `commands/` or `cli/`.
- `docs/` must not import from `cli/` or `commands/`.
- `command-search/` may import from `cli/`, `commands/`, `docs/`, and `command-internal/`. Nothing under `command-internal/`, and no command other than `commands/help/`, imports from `command-search/`: a command attaches its search hints through `command-internal/search-hints.ts`, and `help search` reaches the engine only through `command-search.layer.ts`.
- Only `command-search/command-search.layer.ts` loads the search engine, MiniSearch and the committed surface, by dynamic import, so ordinary commands never pay for them. Outside the engine itself, only `make-command-search.ts` imports it at runtime; every other file imports its types only.
- Commands must not import another command's internals.

Use direct file imports. Do not add barrel `index.ts` files.

## Naming Rules

Folders are lowercase everywhere.

Command files:

```text
commands/login/
  login.command.ts
  login.handler.ts
  login.errors.ts
  login.integration.test.ts
  login.e2e.test.ts
```

Shared concern files:

```text
auth/
  command-credentials.service.ts
  command-credentials.layer.ts
  errors.ts
```

Rules:

- Command files use the command name as a prefix.
- Flow files use `<topic>.flow.ts`.
- Shared service files use `<topic>.service.ts`.
- Shared layer files use `<topic>.layer.ts`.
- Do not prefix leaf files with the slice name.
  - `trace-export.layer.ts`, not `telemetry.trace-export.layer.ts`
  - `command-credentials.service.ts`, not `auth.command-credentials.service.ts`

## Symbol Naming

- Service symbols are plain nouns: `Tty`, `Analytics`, `Output`.
- Layer exports use concrete `*Layer` names: `ttyLayer`, `analyticsLayer`, `outputLayer`.
- Do not use `.Default`.
- Do not rely on `static layer` as the default pattern for shared concern slices.

## Slice Layout

Each shared concern slice should prefer this shape:

```text
<slice>/
  <topic>.service.ts
  <topic>.layer.ts
  errors.ts
  types.ts
  schemas.ts
```

Only keep the root files the slice actually needs. Root-of-slice files are for real slice-owned artifacts such as:

- `errors.ts`
- `types.ts`
- `schemas.ts`
- `consent.ts`
- `identity.ts`
- `json-formatter.ts`

Only introduce `services/` or `layers/` folders later if a slice becomes genuinely crowded or needs distinct implementation families. They are an exception, not the default.

If code is shared across multiple commands, move it into the owning concern slice. If it is only used by one command, keep it inside that command.

`docs/` is a special slice. It may contain pure helpers such as:

- `command-docs.ts`

## Command-Local Folders

Commands stay flat by default. Add extra folders only when the command genuinely needs them:

- `flows/` for orchestration paths
- `ui/` for Ink mini-app code and UI-local state/model files

Do not add generic `lib/`, `utils/`, or `modes/` folders inside commands.

If a command needs private DI, prefer colocated `*.service.ts` and `*.layer.ts` files in the command folder instead of adding nested folders by default.

## Error Placement

- Slice-wide errors live at the slice root in `errors.ts`.
- Command-specific errors live in `<command>.errors.ts`.
- If an error starts command-local and becomes shared, promote it to the owning concern slice.

## Comments

- Comment shared boundaries and non-obvious orchestration, not every file mechanically.
- Prefer short file headers on meaningful `*.service.ts` and `*.layer.ts` files.
- Use section comments in large layer files when the implementation has distinct phases or policy branches.
- Avoid comments on trivial wrappers and obvious code paths.
- Avoid comments that only restate the code line by line.

Examples where comments are expected:

- `telemetry/trace-export.layer.ts`
- `output/output.layer.ts`
- `auth/command-credentials.layer.ts`

Consistency does not mean every service or layer file needs a header. The goal is high-signal comments on important boundaries.
