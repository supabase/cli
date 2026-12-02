# 0036. A Shared Execution Layer for CLI Commands

**Status**: proposed
**Date**: 2026-12-02

## Problem Statement

If a handler prints a final result before releasing its resources, a script can receive a success result even though cleanup fails. Moving output into a shared executor fixes the ordering for commands that return a finite result. Applying that change to every handler at once would also change commands whose callers rely on their existing output.

## Decision

Keep Effect CLI for parsing and command composition. Separate adoption of the shared invocation lifecycle from ownership of the final output. Choose one output owner for each command:

- A managed handler returns a finite result. After the handler and required cleanup succeed, the executor runs optional final presentation and encodes the declared result for machine output. If required cleanup fails, the executor takes the failure path instead.
- A legacy-output handler can adopt shared project resolution, caching and telemetry while continuing to write its own output. It does not also emit a managed result.

## Consequences

Contributors can migrate a command's lifecycle without changing its stdout, stderr or exit behavior. Moving its output later requires checking those behaviors separately. The finite-result executor does not consume a byte stream: commands such as `db dump` and `test db` keep their existing handlers. This decision does not specify how a future executor should represent bytes in machine output.

## See Also

- [Command execution guide: choosing a handler](../../apps/cli/docs/code-structure.md#command-execution)
