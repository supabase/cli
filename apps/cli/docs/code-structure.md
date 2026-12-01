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

Use this map when adding a managed command or deciding where a change belongs. For the rationale, see
[ADR 0036: A Shared Execution Layer for CLI Commands](../../../docs/adr/0036-a-shared-execution-layer-for-cli-commands.md).

| Interface                          | Use it for                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Declaration (`withManagedHandler`) | Connect inputs to the handler. Declare a schema in `output` for a final structured result.                                                                                                                                                             |
| `handler`                          | Run the operation, produce its data, and decide whether to retry or fail. Return the declared result instead of formatting it for machine output.                                                                                                      |
| `CommandUX`                        | Use for every handler message, including progress and prompts. `CommandUX` applies the active output mode, so handlers do not branch on format. Use `withByteSink` for incremental byte writes and send messages to stderr while stdout carries bytes. |
| `hooks`                            | Register optional callbacks for named points in a managed command's lifecycle. The command defines what to do; the executor decides whether and when each callback runs.                                                                               |
| `CommandExecutor.run`              | Apply shared delivery, failure, cancellation, and cleanup policy. Change it for behavior shared across commands, not for a command-specific payload.                                                                                                   |

Both `withManagedHandler` and `withLegacyOutputHandler` accept an optional `resolveProject`.
It receives the parsed flags and runs before the handler, with access to the required runtime
services. Return a `string` for a required ref or `Option<string>` for an optional ref. The handler
receives the same flags and the resolver's result as its second argument. Without a resolver, the
handler receives only the flags.

If resolution fails, the executor does not start the handler, cache a ref, or flush telemetry
state. Once the handler starts, the executor finalizes even on failure or interruption: it caches
a present ref before flushing telemetry state once. A missing ref skips only the cache write.

In v3, the shared writer passes bytes through unchanged in all output modes. A command cannot stream bytes alongside a structured machine result on the same stdout. The [db dump handler](../src/commands/db/dump/dump.handler.ts), for
example, opens a byte stream for stdout but uses a file sink for `--file` writes.

### Lifecycle Hooks

Use a hook when a message should wait until the command's outcome is known and required cleanup has finished.
Legacy handlers own their output and do not use managed hooks.

`hooks.onResultReady` lets a schema-backed command present its result after cleanup succeeds and before the executor writes machine output.

### Failure Reporting

In machine modes, a typed failure is reported as a structured error on stdout. Two cases send a plain message to stderr instead, and neither changes text-mode reporting:

- The first non-empty write to a `withByteSink` stream reserves stdout for bytes for the rest of the invocation. Later failures, including errors during cleanup, go to stderr. Opening a stream without writing reserves nothing.
- An error class that declares `ReportOnStderrId` (see [output errors](../src/shared/output/errors.ts)) goes to stderr even when stdout is empty. `DbDumpRunError` declares it, so a failed `pg_dump` never puts a structured error where a script expects SQL.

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
