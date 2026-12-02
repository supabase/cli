# 0036. A Shared Execution Layer for CLI Commands

**Status**: proposed
**Date**: 2026-12-01

## Problem Statement

When commands assemble their own wrappers, every author has to remember which policies apply and in what order. The order matters to callers: a command can announce success before required cleanup fails, or delay a successful result while telemetry is pending.

## Decision

Keep Effect CLI for parsing, help, and command composition. Commands define their inputs, operation, result contract, and human-facing presentation. A shared executor applies output, error handling, telemetry, and lifecycle policy by default.

The executor owns the point at which a managed command can report completion. Scoped services still release the resources they acquire. Terminal success waits for the operation and required cleanup. Optional telemetry and cache work follow delivery and do not determine success.

## Consequences

Managed commands declare a result schema and return their data. The executor uses that schema to encode the machine result, so handlers need not inspect the output format or implement encoding. Commands that stream their result to stdout keep their existing writers.

Adopting the executor preserves existing payloads, errors, and exit codes. A command can migrate its lifecycle before its output; moving to shared execution does not authorize a new result contract.

## See Also

- [RFC: A Shared Execution Layer for CLI Commands](https://linear.app/supabase/document/rfc-a-shared-execution-layer-for-cli-commands-00d8d32a385b)
- [Command execution guide: choosing an interface](../../apps/cli/docs/code-structure.md#command-execution)
