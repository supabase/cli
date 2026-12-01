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
- Shared concern slices still split contracts from implementations:
  - `*.service.ts` defines Effect services and public interfaces
  - `*.layer.ts` defines live implementations and wiring

This split keeps the service contract readable on its own and prevents large implementation files from turning the service definition into a mixed abstraction + wiring file. The flatter layout is preferred because it maximizes colocation and avoids adding extra folders when the file suffix already communicates the role clearly.

## Command execution

Both `withManagedHandler` and `withLegacyOutputHandler` accept an optional `resolveProject`.
It receives the parsed flags and runs before the handler, with access to the required runtime
services. Return a `string` for a required ref or `Option<string>` for an optional ref. The handler
receives the same flags and the resolver's result as its second argument. Without a resolver, the
handler receives only the flags.

If resolution fails, the executor does not start the handler, cache a ref, or flush telemetry
state. Once the handler starts, the executor finalizes even on failure or interruption: it caches
a present ref before flushing telemetry state once. A missing ref skips only the cache write.

Schema-backed managed handlers return structured output. Their `onResultReady` hook runs after
successful handler and required-layer cleanup, before the machine result is written.

Managed commands may supply a `byteStream` adapter independently of their `output` schema. For
each `CommandByteStream.withSink` call, the executor acquires the adapter's sink in a fresh scope.
The adapter receives the selected output format and an awaited `deliver` function. Both the handler
and adapter await each write before producing more bytes. The executor tracks actual delivery
attempts and rejects writes after the scope closes. Ordinary `CommandUX` writes are not part of
this stream. A command with a schema can return a machine result without opening a stream, but
cannot open a byte stream alongside a structured machine result on the same stdout.

The `dbDumpByteStream` adapter forwards bytes unchanged in text, JSON, and stream-json. `db dump`
uses it for each stdout attempt, including retries, empty dumps, and dry runs. Real `--file` writes
use only the file sink. Once any nonempty chunk is attempted, machine failures are not appended to
stdout. Opening a sink or delivering an empty chunk alone does not change failure reporting.

Schema-backed and void managed handlers can use `onFailureReady(error, { ux })` for typed failures
from handler execution, project resolution, or managed flag validation. The hook runs after cleanup,
including release of acquired required layers when flag validation rejects before the handler runs.
The hook is skipped on defects and interruption. Only a stderr line written through the hook's `ux`
replaces default reporting. `suppressInTextMode` leaves text-mode rendering in place. Legacy
handlers own their writes and do not use managed hooks.

## Dependency Direction

- `cli/` may import from `commands/`, `docs/`, and concern slices.
- `commands/` may import from concern slices.
- `auth/`, `config/`, `output/`, `runtime/`, and `telemetry/` must not import from `commands/` or `cli/`.
- `docs/` must not import from `cli/` or `commands/`.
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
